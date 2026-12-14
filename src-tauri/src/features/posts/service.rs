use crate::app::state::AppState;
use crate::features::posts::summary::{
    build_post_page_blocking, build_post_page_unfiltered_blocking, creator_names_blocking,
};
use crate::shared::config::PAGE_SIZE;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{
    Attachment, Comment, CreatorSummary, DownloadRecord, MediaFilter, MediaKind, Post, PostDetail,
    PostPage, PostSummary, Revision,
};
use crate::shared::security::sanitize_html;
use crate::shared::task::blocking;
use std::collections::HashSet;
use std::sync::{Arc, OnceLock};
use tokio_util::sync::CancellationToken;

/// Provider metadata lookups are shared by feed summaries, downloads and
/// detail enrichment. Cap them so a page of cloud links cannot flood a
/// provider at once.
static MEDIA_RESOLVE_GATE: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();

fn media_resolve_gate() -> Arc<tokio::sync::Semaphore> {
    MEDIA_RESOLVE_GATE
        .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(4)))
        .clone()
}

/// Post feeds, detail enrichment and comment/revision orchestration.
/// Tauri commands stay thin wrappers around this service.
enum ProviderMedia {
    Remote(Box<crate::infra::providers::remote::RemoteMedia>),
    Proton(Box<crate::infra::providers::proton::ProtonFile>),
}

fn marks_attachment_unavailable(error: &AppError) -> bool {
    matches!(error, AppError::NotFound | AppError::Unavailable(_))
}

fn media_kind_from_download(value: &str) -> Option<MediaKind> {
    MediaKind::from_str_value(value)
}

fn sort_post_summaries_oldest(posts: &mut [PostSummary]) {
    posts.sort_by(|left, right| {
        let left_time = left.published.or(left.added).unwrap_or(0);
        let right_time = right.published.or(right.added).unwrap_or(0);
        left_time
            .cmp(&right_time)
            .then_with(|| left.id.cmp(&right.id))
    });
}

/// Collect the real media kinds from resolved attachments. Unresolved, locked
/// and unavailable links are ignored so Audio only never treats a failed
/// provider lookup as audio.
fn attachment_media_kinds(attachments: &[Attachment]) -> Vec<MediaKind> {
    let mut kinds = Vec::new();
    for attachment in attachments {
        if attachment.resolving
            || attachment.locked
            || attachment.preview_only
            || attachment.unavailable
            || attachment.local_path.is_some()
        {
            continue;
        }
        if !kinds.contains(&attachment.kind) {
            kinds.push(attachment.kind);
        }
    }
    kinds
}

/// Oldest-first pages walk the newest-first feed backwards. `end` is the
/// exclusive newest-first index boundary; the returned window is the 50 posts
/// immediately older than it.
fn oldest_page_window(end: i64) -> (i64, i64) {
    let end = end.max(0);
    ((end - PAGE_SIZE).max(0), end)
}

/// The first oldest page scans a few windows so a creator whose oldest posts
/// are all hidden by filters does not open on an empty tab. Later pages keep
/// the normal one-window response and the UI can continue with Load next page.
const OLDEST_FIRST_PAGE_SCAN_LIMIT: usize = 6;

/// Newest-first page offsets needed to read the index range `[start, end)`.
/// The API only accepts 50-post page offsets, so a 50-post window may straddle
/// two pages when the feed length is not a multiple of 50.
fn range_page_offsets(start: i64, end: i64) -> Vec<i64> {
    if end <= start {
        return Vec::new();
    }
    let first = (start / PAGE_SIZE) * PAGE_SIZE;
    let last = ((end - 1) / PAGE_SIZE) * PAGE_SIZE;
    let mut offsets = Vec::new();
    let mut offset = first;
    loop {
        offsets.push(offset);
        if offset >= last {
            break;
        }
        offset += PAGE_SIZE;
    }
    offsets
}

/// Prefer a completed local download over the remote attachment. This also
/// clears the provider loading marker so post detail never resolves MEGA,
/// Proton or remote-drive metadata for a file that is already on disk.
fn apply_local_downloads(
    attachments: &mut [Attachment],
    downloads: &[DownloadRecord],
    download_dir: &std::path::Path,
) {
    for attachment in attachments.iter_mut() {
        let record = downloads
            .iter()
            .find(|record| record.url == attachment.url || record.url == attachment.download_url)
            // Signed archive URLs rotate. The file name is stable within one
            // post, so use it as a fallback when the recorded URL no longer
            // matches the freshly signed one.
            .or_else(|| {
                (!attachment.name.trim().is_empty())
                    .then(|| {
                        downloads
                            .iter()
                            .find(|record| record.file_name == attachment.name)
                    })
                    .flatten()
            });
        let Some(record) = record else {
            continue;
        };
        if record.file_path.trim().is_empty() {
            continue;
        }
        // A completed row can outlive the file (deleted by the user, or an
        // old iOS container path). Only claim a local path that still exists.
        let recorded = std::path::Path::new(&record.file_path);
        let Some(found) = crate::infra::downloads::locate_download(download_dir, recorded) else {
            continue;
        };
        let local_path = found.path.to_string_lossy().to_string();
        attachment.local_path = Some(local_path);
        if !record.file_name.trim().is_empty() {
            attachment.name = record.file_name.clone();
            attachment.ext = crate::shared::security::file_extension(&record.file_name);
        }
        if let Some(kind) = media_kind_from_download(&record.media_kind) {
            attachment.kind = kind;
        }
        attachment.locked = false;
        attachment.resolving = false;
        attachment.unavailable = false;
    }
}

pub(crate) struct PostService {
    state: AppState,
}

impl PostService {
    pub(crate) fn new(state: AppState) -> Self {
        Self { state }
    }

    pub(crate) async fn recent(
        &self,
        offset: i64,
        request_id: Option<&str>,
    ) -> AppResult<PostPage> {
        let token = request_id.map(|id| self.state.register_cancel(id));
        let result = self
            .state
            .api
            .recent_posts(offset, None, token.as_ref())
            .await;
        if let Some(id) = request_id {
            self.state.finish_cancel(id);
        }
        let posts = result?;
        build_post_page_blocking(&self.state, &posts, offset, false).await
    }

    pub(crate) async fn summary(
        &self,
        service: &str,
        creator_id: &str,
        post_id: &str,
        resolve_drive_info: bool,
    ) -> AppResult<PostSummary> {
        let post = self
            .state
            .api
            .post(service, creator_id, post_id, None)
            .await?;
        if crate::features::posts::filters::is_creator_blocked(
            &post.service,
            &post.user,
            &self.state.settings(),
        ) {
            return Err(AppError::Blocked);
        }
        let creator = {
            let db = Arc::clone(&self.state.db);
            let service = post.service.clone();
            let user = post.user.clone();
            blocking(move || db.get_creator(&service, &user)).await?
        };
        let mut summary =
            PostSummary::from_post(&self.state.cfg, &post, creator.map(|creator| creator.name));
        if resolve_drive_info && summary.media_pending {
            let attachments: Vec<Attachment> = post
                .all_files_including_direct()
                .into_iter()
                .filter_map(|file| Attachment::new(&self.state.cfg, &file))
                .collect();
            if let Ok(resolved) = self
                .resolve_attachments(attachments, Some((&post.service, &post.user, &post.id)))
                .await
            {
                summary.media_kinds = attachment_media_kinds(&resolved);
                summary.media_pending = false;
            }
        }
        Ok(summary)
    }

    pub(crate) async fn detail(
        &self,
        service: &str,
        creator_id: &str,
        post_id: &str,
        request_id: Option<&str>,
    ) -> AppResult<PostDetail> {
        let token = request_id.map(|id| self.state.register_cancel(id));
        let result = self
            .state
            .api
            .post(service, creator_id, post_id, token.as_ref())
            .await;
        if let Some(id) = request_id {
            self.state.finish_cancel(id);
        }
        let mut post = result?;
        if crate::features::posts::filters::is_creator_blocked(
            &post.service,
            &post.user,
            &self.state.settings(),
        ) {
            return Err(AppError::Blocked);
        }
        let next = post.next.clone();
        let prev = post.prev.clone();
        post.content = sanitize_html(&post.content);
        let mut attachments = self
            .state
            .post_media_cache
            .get(&post.service, &post.user, &post.id)
            .unwrap_or_else(|| {
                post.all_files_including_direct()
                    .into_iter()
                    .filter_map(|file| Attachment::new(&self.state.cfg, &file))
                    .collect()
            });
        let db = Arc::clone(&self.state.db);
        let post_service = post.service.clone();
        let post_creator = post.user.clone();
        let post_id_value = post.id.clone();
        let downloads =
            blocking(move || db.downloads_for_post(&post_service, &post_creator, &post_id_value))
                .await?;
        apply_local_downloads(&mut attachments, &downloads, &self.state.download_dir());
        let creator = {
            let db = Arc::clone(&self.state.db);
            let post_service = post.service.clone();
            let post_creator = post.user.clone();
            blocking(move || db.get_creator(&post_service, &post_creator))
                .await?
                .or_else(|| {
                    Some(CreatorSummary {
                        id: post.user.clone(),
                        name: post.user.clone(),
                        service: post.service.clone(),
                        ..Default::default()
                    })
                })
        };
        Ok(PostDetail {
            post,
            attachments,
            creator,
            next,
            prev,
        })
    }

    /// Resolve external provider metadata for attachments returned by the
    /// fast post-detail path. Folder links are expanded here so the initial
    /// post render never waits on cloud-drive APIs.
    pub(crate) async fn resolve_attachments(
        &self,
        mut attachments: Vec<Attachment>,
        cache_key: Option<(&str, &str, &str)>,
    ) -> AppResult<Vec<Attachment>> {
        // Public Drive, MEGA and Proton folder links are expanded into their
        // individual files so they can be played, queued and downloaded like
        // direct links.
        // Folder walks are network-bound and currently have no request token.
        // Put an overall ceiling on the enrichment step so a malicious or
        // very large share cannot hold the post open indefinitely.
        let fallback = attachments.clone();
        if let Ok(expanded) = tokio::time::timeout(
            std::time::Duration::from_secs(120),
            crate::infra::providers::remote::expand_folders(
                &self.state.mega,
                &self.state.proton,
                &self.state.remote,
                attachments,
            ),
        )
        .await
        {
            attachments = expanded;
        } else {
            attachments = fallback;
        }
        // MEGA links hide their filename, size and media kind behind encrypted
        // attributes. Proton and the other provider links have no media
        // extension either. Resolve them now so the player queue and attachment
        // list classify them like any other archive file. Failures stay
        // non-fatal: the link is still visible and the player reports the error
        // on demand.
        for attachment in attachments.iter_mut() {
            if attachment.locked || attachment.local_path.is_some() {
                continue;
            }
            if crate::infra::providers::resolution_kind(&attachment.url)
                == crate::infra::providers::ResolutionKind::Mega
            {
                match self.state.mega.resolve(&attachment.url).await {
                    Ok(file) => {
                        attachment.name = file.name.clone();
                        attachment.ext = crate::shared::security::file_extension(&file.name);
                        attachment.kind = file.kind();
                        // Images need a real image URL for the thumbnail grid.
                        // Videos and audio resolve to a loopback URL when the
                        // player opens them.
                        if attachment.kind == MediaKind::Image {
                            let source = self
                                .state
                                .mega
                                .decrypt_link(&attachment.url)
                                .await
                                .ok()
                                .flatten()
                                .unwrap_or_else(|| attachment.url.clone());
                            let stream =
                                if crate::infra::providers::mega::parse_folder_file_link(&source)
                                    .is_some()
                                {
                                    Some(crate::infra::providers::mega::MegaStream::new_folder(
                                        self.state.mega.clone(),
                                        source.clone(),
                                        file.clone(),
                                    )?)
                                } else {
                                    crate::infra::providers::mega::parse_file_link(&source).map(
                                        |link| {
                                            crate::infra::providers::mega::MegaStream::new(
                                                self.state.mega.client_clone(),
                                                link,
                                                file.clone(),
                                            )
                                        },
                                    )
                                };
                            if let Some(stream) = stream {
                                attachment.thumbnail_url =
                                    Some(self.state.media_server.register_mega(stream));
                            }
                        }
                    }
                    Err(AppError::PasswordRequired { .. }) => attachment.locked = true,
                    Err(error) if marks_attachment_unavailable(&error) => {
                        attachment.unavailable = true;
                    }
                    Err(_) => {}
                }
            }
        }

        // Provider lookups can each take a second or two. Resolve them in
        // parallel (with a small concurrency cap) so a post full of Dropbox
        // links does not open one request at a time.
        let gate = media_resolve_gate();
        let mut jobs = tokio::task::JoinSet::new();
        for (index, attachment) in attachments.iter().enumerate() {
            let resolution = crate::infra::providers::resolution_kind(&attachment.url);
            if attachment.locked
                || attachment.local_path.is_some()
                || resolution == crate::infra::providers::ResolutionKind::Mega
            {
                continue;
            }
            let is_proton = resolution == crate::infra::providers::ResolutionKind::Proton;
            if !is_proton && resolution != crate::infra::providers::ResolutionKind::Remote {
                continue;
            }
            let state = self.state.clone();
            let url = attachment.url.clone();
            let gate = gate.clone();
            jobs.spawn(async move {
                let _permit = gate.acquire_owned().await.ok();
                let result = if is_proton {
                    state
                        .proton
                        .resolve(&url)
                        .await
                        .map(Box::new)
                        .map(ProviderMedia::Proton)
                } else {
                    state
                        .remote
                        .resolve(&url)
                        .await
                        .map(Box::new)
                        .map(ProviderMedia::Remote)
                };
                (index, result)
            });
        }
        while let Some(joined) = jobs.join_next().await {
            let Ok((index, result)) = joined else {
                continue;
            };
            let Some(attachment) = attachments.get_mut(index) else {
                continue;
            };
            match result {
                Ok(ProviderMedia::Remote(media)) => {
                    attachment.name = media.name.clone();
                    attachment.ext = crate::shared::security::file_extension(&media.name);
                    attachment.kind = media.kind;
                    attachment.provider = media.provider;
                    if attachment.kind == MediaKind::Image {
                        let source = media.source(self.state.remote.client().clone());
                        attachment.thumbnail_url =
                            Some(self.state.media_server.register_remote(source));
                    }
                }
                Ok(ProviderMedia::Proton(file)) => {
                    attachment.name = file.name.clone();
                    attachment.ext = crate::shared::security::file_extension(&file.name);
                    attachment.kind = file.kind;
                    attachment.provider = crate::infra::providers::MediaProvider::Proton;
                    if attachment.kind == MediaKind::Image {
                        let stream = crate::infra::providers::proton::ProtonStream::new(*file);
                        attachment.thumbnail_url =
                            Some(self.state.media_server.register_proton(stream));
                    }
                }
                Err(AppError::PasswordRequired { .. }) => attachment.locked = true,
                Err(error) if marks_attachment_unavailable(&error) => {
                    attachment.unavailable = true;
                }
                Err(_) => {}
            }
        }
        for attachment in attachments.iter_mut() {
            attachment.resolving = false;
        }
        if let Some((service, creator_id, post_id)) = cache_key {
            // The cache holds provider metadata only. Local paths are resolved
            // again by the fast detail path from the downloads table, so a
            // moved iOS container cannot leave a stale path in this entry.
            let mut cached = attachments.clone();
            for attachment in &mut cached {
                attachment.local_path = None;
            }
            self.state
                .post_media_cache
                .insert(service, creator_id, post_id, cached);
        }
        Ok(attachments)
    }

    pub(crate) async fn comments(
        &self,
        service: &str,
        creator_id: &str,
        post_id: &str,
        request_id: Option<&str>,
    ) -> AppResult<Vec<Comment>> {
        if crate::features::posts::filters::is_creator_blocked(
            service,
            creator_id,
            &self.state.settings(),
        ) {
            return Err(AppError::Blocked);
        }
        let token = request_id.map(|id| self.state.register_cancel(id));
        let result = self
            .state
            .api
            .comments(service, creator_id, post_id, token.as_ref())
            .await;
        if let Some(id) = request_id {
            self.state.finish_cancel(id);
        }
        Ok(result?
            .into_iter()
            .map(|mut comment| {
                comment.content = sanitize_html(&comment.content);
                for revision in &mut comment.revisions {
                    revision.content = sanitize_html(&revision.content);
                }
                comment
            })
            .collect())
    }

    pub(crate) async fn revisions(
        &self,
        service: &str,
        creator_id: &str,
        post_id: &str,
        request_id: Option<&str>,
    ) -> AppResult<Vec<Revision>> {
        if crate::features::posts::filters::is_creator_blocked(
            service,
            creator_id,
            &self.state.settings(),
        ) {
            return Err(AppError::Blocked);
        }
        let token = request_id.map(|id| self.state.register_cancel(id));
        let result = self
            .state
            .api
            .revisions(service, creator_id, post_id, token.as_ref())
            .await;
        if let Some(id) = request_id {
            self.state.finish_cancel(id);
        }
        Ok(result?
            .into_iter()
            .map(|mut revision| {
                revision.post.content = sanitize_html(&revision.post.content);
                revision
            })
            .collect())
    }

    pub(crate) async fn creator_posts(
        &self,
        service: &str,
        creator_id: &str,
        offset: i64,
        query: Option<&str>,
        sort: Option<&str>,
        request_id: Option<&str>,
    ) -> AppResult<PostPage> {
        if crate::features::posts::filters::is_creator_blocked(
            service,
            creator_id,
            &self.state.settings(),
        ) {
            return Err(AppError::Blocked);
        }
        let oldest = matches!(sort, Some("oldest"));
        let token = request_id.map(|id| self.state.register_cancel(id));
        let result = async {
            if oldest {
                self.oldest_creator_posts_page(service, creator_id, offset, query, token.as_ref())
                    .await
            } else {
                if offset < 0 {
                    return Err(AppError::Validation("offset must not be negative".into()));
                }
                let posts = self
                    .state
                    .api
                    .creator_posts(service, creator_id, offset, query, token.as_ref())
                    .await?;
                build_post_page_blocking(&self.state, &posts, offset, true).await
            }
        }
        .await;
        if let Some(id) = request_id {
            self.state.finish_cancel(id);
        }
        result
    }

    /// Walk the newest-first feed backwards and return one 50-post window in
    /// oldest-first order. `cursor` is `-1` for the oldest posts, then the
    /// returned page offset for each older window. This keeps every response
    /// at 50 posts instead of returning the short tail page first, which used
    /// to render an empty creator tab whenever that tail page was filtered.
    async fn oldest_creator_posts_page(
        &self,
        service: &str,
        creator_id: &str,
        cursor: i64,
        query: Option<&str>,
        cancel: Option<&CancellationToken>,
    ) -> AppResult<PostPage> {
        if cursor > 1_000_000 {
            return Err(AppError::Validation("offset is too large".into()));
        }
        let first_page = cursor < 0;
        let mut end = if first_page {
            self.creator_post_total(service, creator_id, query, cancel)
                .await?
        } else {
            cursor
        };
        let mut scanned = 0;
        loop {
            let (start, window_end) = oldest_page_window(end);
            let posts = self
                .creator_posts_between(service, creator_id, start, window_end, query, cancel)
                .await?;
            let mut page = build_post_page_blocking(&self.state, &posts, start, true).await?;
            page.has_more = start > 0;
            sort_post_summaries_oldest(&mut page.items);
            if !first_page
                || !page.items.is_empty()
                || start == 0
                || scanned + 1 >= OLDEST_FIRST_PAGE_SCAN_LIMIT
            {
                return Ok(page);
            }
            // Every post in this window was hidden by a filter. Move toward
            // newer posts and keep looking so the oldest tab shows content.
            scanned += 1;
            end = start;
        }
    }

    /// Count the newest-first creator feed. The archive only exposes offsets,
    /// so probe exponentially and then binary-search the last non-empty page.
    async fn creator_post_total(
        &self,
        service: &str,
        creator_id: &str,
        query: Option<&str>,
        cancel: Option<&CancellationToken>,
    ) -> AppResult<i64> {
        let mut low = 0i64;
        let mut low_len = self
            .state
            .api
            .creator_posts(service, creator_id, 0, query, cancel)
            .await?
            .len() as i64;
        if low_len < PAGE_SIZE {
            return Ok(low_len);
        }

        let mut high: Option<i64> = None;
        let mut step = PAGE_SIZE;
        while step <= 1_000_000 {
            let page = self
                .state
                .api
                .creator_posts(service, creator_id, step, query, cancel)
                .await?;
            if page.is_empty() {
                high = Some(step);
                break;
            }
            low = step;
            low_len = page.len() as i64;
            if low_len < PAGE_SIZE {
                return Ok(low + low_len);
            }
            let Some(next) = step.checked_mul(2) else {
                break;
            };
            step = next;
        }

        let Some(mut high) = high else {
            return Ok(low + low_len);
        };
        while high - low > PAGE_SIZE {
            let mid = low + ((high - low) / (PAGE_SIZE * 2)) * PAGE_SIZE;
            if mid <= low {
                break;
            }
            let page = self
                .state
                .api
                .creator_posts(service, creator_id, mid, query, cancel)
                .await?;
            if page.is_empty() {
                high = mid;
            } else {
                low = mid;
                low_len = page.len() as i64;
                if low_len < PAGE_SIZE {
                    return Ok(low + low_len);
                }
            }
        }
        Ok(low + low_len)
    }

    /// Read the newest-first index range `[start, end)` and return it in feed
    /// order. The range is at most one page window, so this fetches one or two
    /// archive pages.
    async fn creator_posts_between(
        &self,
        service: &str,
        creator_id: &str,
        start: i64,
        end: i64,
        query: Option<&str>,
        cancel: Option<&CancellationToken>,
    ) -> AppResult<Vec<Post>> {
        let mut posts = Vec::new();
        for page_offset in range_page_offsets(start, end) {
            let page = self
                .state
                .api
                .creator_posts(service, creator_id, page_offset, query, cancel)
                .await?;
            for (index, post) in page.into_iter().enumerate() {
                let global = page_offset + index as i64;
                if global >= start && global < end {
                    posts.push((global, post));
                }
            }
        }
        posts.sort_by_key(|(index, _)| *index);
        Ok(posts.into_iter().map(|(_, post)| post).collect())
    }

    /// Resolve cloud-provider metadata for a scan page so each summary carries
    /// the real media kinds instead of the extension guess. Only posts with
    /// provider links do any network work, with a small concurrency cap so a
    /// page full of Drive links cannot flood the providers.
    async fn resolve_scan_media_kinds(
        state: &AppState,
        posts: &[Post],
        cancel: Option<&CancellationToken>,
    ) -> Vec<Option<Vec<MediaKind>>> {
        let mut results: Vec<Option<Vec<MediaKind>>> = vec![None; posts.len()];
        let gate = media_resolve_gate();
        let mut jobs = tokio::task::JoinSet::new();
        for (index, post) in posts.iter().enumerate() {
            let attachments: Vec<Attachment> = post
                .all_files_including_direct()
                .into_iter()
                .filter_map(|file| Attachment::new(&state.cfg, &file))
                .collect();
            if !attachments
                .iter()
                .any(crate::shared::models::Attachment::needs_kind_resolution)
            {
                continue;
            }
            if cancel.map(CancellationToken::is_cancelled).unwrap_or(false) {
                break;
            }
            let state = state.clone();
            let gate = gate.clone();
            jobs.spawn(async move {
                let _permit = gate.acquire_owned().await.ok();
                let mut attachments = crate::infra::providers::remote::expand_folders(
                    &state.mega,
                    &state.proton,
                    &state.remote,
                    attachments,
                )
                .await;
                for attachment in attachments.iter_mut() {
                    let _ = crate::infra::providers::resolve_attachment_kind(
                        &state.mega,
                        &state.proton,
                        &state.remote,
                        attachment,
                    )
                    .await;
                }
                let kinds = attachment_media_kinds(&attachments);
                (index, (!kinds.is_empty()).then_some(kinds))
            });
        }
        while let Some(joined) = jobs.join_next().await {
            let Ok((index, kinds)) = joined else {
                continue;
            };
            if let Some(slot) = results.get_mut(index) {
                *slot = kinds;
            }
        }
        results
    }

    /// Creator post feed without the global content filters. The creator
    /// download dialog applies its own date, keyword and media filters, so
    /// provider metadata must be resolved here first.
    pub(crate) async fn creator_download_posts(
        &self,
        service: &str,
        creator_id: &str,
        offset: i64,
        request_id: Option<&str>,
    ) -> AppResult<PostPage> {
        if crate::features::posts::filters::is_creator_blocked(
            service,
            creator_id,
            &self.state.settings(),
        ) {
            return Err(AppError::Blocked);
        }
        let token = request_id.map(|id| self.state.register_cancel(id));
        let result = async {
            let posts = self
                .state
                .api
                .creator_posts(service, creator_id, offset, None, token.as_ref())
                .await?;
            let resolved =
                Self::resolve_scan_media_kinds(&self.state, &posts, token.as_ref()).await;
            let mut page = build_post_page_unfiltered_blocking(&self.state, posts, offset).await?;
            for (item, resolved) in page.items.iter_mut().zip(resolved) {
                if let Some(kinds) = resolved {
                    item.media_kinds = kinds;
                    item.media_pending = false;
                }
            }
            Ok(page)
        }
        .await;
        if let Some(id) = request_id {
            self.state.finish_cancel(id);
        }
        result
    }

    /// The Popular feed is parsed from server-rendered cards, which only expose
    /// an attachment count. When a media filter is active, fetch the real post
    /// summaries so Files only can tell images from other files and text-only
    /// cards are not kept alive by their cover image.
    async fn enrich_popular_media(
        state: &AppState,
        items: &mut [PostSummary],
        filter: MediaFilter,
        hide_unavailable: bool,
    ) {
        let gate = media_resolve_gate();
        let mut jobs = tokio::task::JoinSet::new();
        for (index, item) in items.iter().enumerate() {
            // Files and pictures only needs details for cards that report no
            // attachments; a non-zero count is already enough to keep them.
            // Hide-unavailable still needs the detail pass to detect an
            // imported post whose files exceeded the archive limit.
            if filter == MediaFilter::FilesAndPictures
                && item.attachment_count > 0
                && !hide_unavailable
            {
                continue;
            }
            let state = state.clone();
            let service = item.service.clone();
            let user = item.user.clone();
            let id = item.id.clone();
            let creator_name = item.creator_name.clone();
            let gate = gate.clone();
            jobs.spawn(async move {
                let _permit = gate.acquire_owned().await.ok()?;
                let post = state.api.post(&service, &user, &id, None).await.ok()?;
                let summary = PostSummary::from_post(&state.cfg, &post, creator_name);
                Some((index, summary))
            });
        }
        while let Some(joined) = jobs.join_next().await {
            let Ok(Some((index, summary))) = joined else {
                continue;
            };
            let Some(item) = items.get_mut(index) else {
                continue;
            };
            item.attachment_count = summary.attachment_count;
            item.media_kinds = summary.media_kinds;
            item.media_pending = summary.media_pending;
            item.has_cloud_links = summary.has_cloud_links;
            item.unavailable = summary.unavailable;
            item.exceeds_limit = summary.exceeds_limit;
            if item.thumbnail_url.is_none() {
                item.thumbnail_url = summary.thumbnail_url;
            }
        }
    }

    pub(crate) async fn popular(
        &self,
        offset: i64,
        request_id: Option<&str>,
    ) -> AppResult<PostPage> {
        crate::shared::security::validate_offset(offset)?;
        let token = request_id.map(|id| self.state.register_cancel(id));
        let result = self
            .state
            .api
            .popular_posts_html(offset, token.as_ref())
            .await;
        if let Some(id) = request_id {
            self.state.finish_cancel(id);
        }
        let html = result?;
        let mut items = crate::features::posts::popular::parse_popular_posts(&html, |_, _| None);
        // Resolve every card's creator name in one blocking-pool batch
        // instead of one synchronous creator query per card on the worker
        // thread.
        let mut seen = HashSet::new();
        let keys: Vec<(String, String)> = items
            .iter()
            .filter_map(|item| {
                let key = (item.service.clone(), item.user.clone());
                seen.insert(key.clone()).then_some(key)
            })
            .collect();
        let names = creator_names_blocking(Arc::clone(&self.state.db), keys).await;
        for item in &mut items {
            if let Some(name) = names.get(&(item.service.clone(), item.user.clone())) {
                item.creator_name = Some(name.clone());
            }
        }
        let has_more = items.len() as i64 >= PAGE_SIZE;
        let settings = self.state.settings();
        let filter = settings.effective_media_filter();
        // Files-only needs the real kinds before it can filter. Files and
        // pictures can be decided from the attachment count on the card.
        // Hide-unavailable is applied lazily by the card once it resolves its
        // summary, so a page does not block on one full post request per card.
        if filter == MediaFilter::FilesOnly
            || (filter == MediaFilter::All && settings.hide_unavailable_posts)
        {
            Self::enrich_popular_media(
                &self.state,
                &mut items,
                filter,
                settings.hide_unavailable_posts,
            )
            .await;
        }
        let show_filtered = settings.shows_filtered_posts_general();
        items.retain_mut(|item| {
            if crate::features::posts::filters::is_creator_blocked(
                &item.service,
                &item.user,
                &settings,
            ) {
                return false;
            }
            let hidden = crate::features::posts::filters::summary_is_hidden(item, &settings);
            if hidden && !show_filtered {
                return false;
            }
            item.filtered_out = hidden;
            true
        });
        Ok(PostPage {
            items,
            offset,
            has_more,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{
        apply_local_downloads, marks_attachment_unavailable, oldest_page_window,
        range_page_offsets, sort_post_summaries_oldest, PostService,
    };
    use crate::app::state::AppState;
    use crate::infra::pawchive_api::ApiClient;
    use crate::shared::config::{NetworkSettings, PawchiveConfig};
    use crate::shared::error::AppError;
    use crate::shared::models::{
        AppSettings, Attachment, DownloadRecord, MediaFilter, MediaKind, PostSummary,
    };
    use std::sync::{Arc, Mutex, RwLock};
    use wiremock::matchers::{method, path, query_param, query_param_is_missing};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn attachment(url: &str, resolving: bool) -> Attachment {
        Attachment {
            name: "mega-handle".into(),
            path: url.into(),
            url: url.into(),
            download_url: url.into(),
            thumbnail_url: None,
            kind: MediaKind::Other,
            provider: crate::infra::providers::MediaProvider::Mega,
            ext: String::new(),
            preview_only: false,
            locked: true,
            resolving,
            unavailable: true,
            local_path: None,
        }
    }

    fn download(url: &str) -> DownloadRecord {
        DownloadRecord {
            id: "dl-1".into(),
            url: url.into(),
            file_path: "/tmp/Downloads/Ada/clip.mp4".into(),
            file_name: "clip.mp4".into(),
            media_kind: "video".into(),
            title: "Clip".into(),
            creator_name: "Ada".into(),
            service: "patreon".into(),
            creator_id: "1".into(),
            post_id: "2".into(),
            playlist_id: None,
            thumbnail_url: None,
            total_bytes: Some(10),
            downloaded_bytes: 10,
            status: "completed".into(),
            error: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn downloaded_attachments_use_the_local_file_without_resolving() {
        let url = "https://mega.nz/file/abc";
        let mut attachments = vec![
            attachment(url, true),
            attachment("https://mega.nz/file/missing", true),
        ];

        let directory = tempfile::tempdir().unwrap();
        let local_file = directory.path().join("clip.mp4");
        std::fs::write(&local_file, b"media").unwrap();
        let mut record = download(url);
        record.file_path = local_file.to_string_lossy().to_string();
        apply_local_downloads(&mut attachments, &[record], directory.path());

        let local = &attachments[0];
        assert_eq!(
            local.local_path.as_deref(),
            Some(local_file.to_str().unwrap())
        );
        assert_eq!(local.name, "clip.mp4");
        assert_eq!(local.kind, MediaKind::Video);
        assert_eq!(local.ext, "mp4");
        assert!(!local.locked);
        assert!(!local.resolving);
        assert!(!local.unavailable);

        assert!(attachments[1].local_path.is_none());
        assert!(attachments[1].resolving);
    }

    #[tokio::test]
    async fn summary_does_not_fetch_cloud_drives() {
        let post = r#"{
            "id": "173930919",
            "user": "95437433",
            "service": "patreon",
            "title": "Belle x Remielle",
            "content": "<p>https://mega.nz/folder/CREzFDTT#BWkWbIj7voywTx7aAPMq1g</p>",
            "file": {
                "name": "0294.png",
                "path": "/2ab/91/ab91cf2b8e13db759c71df7b20561b33697968e616c782cec1f2ed7c4da45757.png"
            },
            "attachments": [],
            "preview_state": "scraped",
            "has_full": true,
            "origin": "import"
        }"#;
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/v1/patreon/user/95437433/post/173930919"))
            .respond_with(ResponseTemplate::new(200).set_body_string(post))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/mega"))
            .respond_with(ResponseTemplate::new(200).set_body_string(r#"[{"f":[]}]"#))
            .expect(0)
            .mount(&server)
            .await;
        let mut state = state_with_api(&server.uri());
        state.mega = crate::infra::providers::mega::MegaResolver::with_folder_api_url(
            reqwest::Client::new(),
            &format!("{}/mega", server.uri()),
        );
        let summary = PostService::new(state)
            .summary("patreon", "95437433", "173930919", false)
            .await
            .unwrap();
        assert!(summary.has_cloud_links);
        assert!(summary.media_pending);
        assert_eq!(summary.media_kinds, vec![MediaKind::Image]);
        server.verify().await;
    }

    #[tokio::test]
    async fn attachment_resolution_seeds_the_post_media_cache() {
        let state = state_with_api("http://127.0.0.1:1");
        let direct = Attachment {
            name: "image.jpg".into(),
            path: "/aa/bb/image.jpg".into(),
            url: "https://file.pawchive.pw/data/aa/bb/image.jpg".into(),
            download_url: "https://file.pawchive.pw/data/aa/bb/image.jpg".into(),
            thumbnail_url: None,
            kind: MediaKind::Image,
            provider: crate::infra::providers::MediaProvider::Pawchive,
            ext: "jpg".into(),
            preview_only: false,
            locked: false,
            resolving: true,
            unavailable: false,
            local_path: None,
        };
        let downloaded = Attachment {
            name: "clip.mp4".into(),
            path: "/aa/bb/clip.mp4".into(),
            url: "https://file.pawchive.pw/data/aa/bb/clip.mp4".into(),
            download_url: "https://file.pawchive.pw/data/aa/bb/clip.mp4".into(),
            thumbnail_url: None,
            kind: MediaKind::Video,
            provider: crate::infra::providers::MediaProvider::Pawchive,
            ext: "mp4".into(),
            preview_only: false,
            locked: false,
            resolving: false,
            unavailable: false,
            local_path: Some("/tmp/Downloads/Ada/clip.mp4".into()),
        };

        let resolved = PostService::new(state.clone())
            .resolve_attachments(vec![direct, downloaded], Some(("patreon", "42", "9")))
            .await
            .unwrap();

        assert_eq!(resolved.len(), 2);
        assert!(!resolved[0].resolving);
        assert_eq!(
            resolved[1].local_path.as_deref(),
            Some("/tmp/Downloads/Ada/clip.mp4")
        );

        let cached = state.post_media_cache.get("patreon", "42", "9").unwrap();
        assert_eq!(cached.len(), 2);
        assert!(!cached[0].resolving);
        assert!(cached[1].local_path.is_none());
        assert!(state.post_media_cache.get("patreon", "42", "10").is_none());
    }

    #[tokio::test]
    async fn detail_uses_cached_resolved_attachments() {
        let post = r#"{
            "id": "1",
            "user": "42",
            "service": "patreon",
            "title": "Resolved post",
            "attachments": [{
                "name": "mega-handle",
                "path": "https://mega.nz/file/abc"
            }]
        }"#;
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/v1/patreon/user/42/post/1"))
            .respond_with(ResponseTemplate::new(200).set_body_string(post))
            .mount(&server)
            .await;

        let state = state_with_api(&server.uri());
        let mut cached = attachment("https://mega.nz/file/abc", true);
        cached.name = "song.mp3".into();
        cached.kind = MediaKind::Audio;
        cached.locked = false;
        cached.unavailable = false;
        cached.resolving = false;
        state
            .post_media_cache
            .insert("patreon", "42", "1", vec![cached]);

        let detail = PostService::new(state)
            .detail("patreon", "42", "1", None)
            .await
            .unwrap();

        assert_eq!(detail.attachments.len(), 1);
        assert_eq!(detail.attachments[0].name, "song.mp3");
        assert_eq!(detail.attachments[0].kind, MediaKind::Audio);
    }

    fn state_with_api(base: &str) -> AppState {
        let cfg = PawchiveConfig {
            api_base: format!("{base}/api/v1"),
            static_base: base.to_string(),
            ..Default::default()
        };
        let api = ApiClient::new(
            cfg.clone(),
            NetworkSettings {
                timeout_secs: 5,
                max_concurrency: 4,
                retries: 0,
                cache_size_mb: 64,
            },
        )
        .unwrap();
        AppState {
            db: Arc::new(crate::infra::sqlite::Db::open_in_memory().unwrap()),
            api,
            cfg,
            settings: Arc::new(RwLock::new(AppSettings::default())),
            cancellations: Arc::new(Mutex::new(Default::default())),
            downloads: Arc::new(Mutex::new(Default::default())),
            download_gate: Arc::new(crate::infra::downloads::DownloadGate::new(1)),
            http: reqwest::Client::new(),
            mega: crate::infra::providers::mega::MegaResolver::new(reqwest::Client::new()),
            proton: Arc::new(crate::infra::providers::proton::ProtonResolver::new()),
            passwords: Arc::new(crate::infra::provider_passwords::ProviderPasswords::in_memory()),
            remote: Arc::new(crate::infra::providers::remote::RemoteResolver::new(
                reqwest::Client::new(),
            )),
            app_data_dir: std::env::temp_dir(),
            default_download_dir: std::env::temp_dir(),
            media_server: crate::infra::local_http::LocalMediaServer::test_instance(),
            post_media_cache: Arc::new(Default::default()),
            account: Arc::new(RwLock::new(None)),
        }
    }

    fn popular_html() -> &'static str {
        r#"
        <article class="post-card post-card--preview" data-id="p1" data-service="patreon" data-user="42">
          <a href="/patreon/user/42/post/p1">
            <header class="post-card__header">Image post</header>
            <img class="post-card__image" src="https://img.pawchive.pw/thumbnail/data/aa/bb/cover1.jpg">
            <div>1 attachment<br>10 favorites</div>
          </a>
        </article>
        <article class="post-card post-card--preview" data-id="p2" data-service="patreon" data-user="42">
          <a href="/patreon/user/42/post/p2">
            <header class="post-card__header">Video post</header>
            <img class="post-card__image" src="https://img.pawchive.pw/thumbnail/data/aa/bb/cover2.jpg">
            <div>1 attachment<br>20 favorites</div>
          </a>
        </article>
        <article class="post-card post-card--preview" data-id="p3" data-service="patreon" data-user="42">
          <a href="/patreon/user/42/post/p3">
            <header class="post-card__header">Text post</header>
            <img class="post-card__image" src="https://img.pawchive.pw/thumbnail/data/aa/bb/cover3.jpg">
            <div>No attachments<br>30 favorites</div>
          </a>
        </article>
        "#
    }

    fn feed_page(start: i64, count: i64) -> Vec<serde_json::Value> {
        (0..count)
            .map(|offset| {
                let index = start + offset;
                serde_json::json!({
                    "id": format!("p{index:03}"),
                    "user": "42",
                    "service": "patreon",
                    "title": format!("Post {index}"),
                    "published": 1_700_000_000_i64 - index,
                })
            })
            .collect()
    }

    fn feed_page_with_origin(
        start: i64,
        count: i64,
        origin: &str,
        has_full: bool,
    ) -> Vec<serde_json::Value> {
        (0..count)
            .map(|offset| {
                let index = start + offset;
                serde_json::json!({
                    "id": format!("p{index:03}"),
                    "user": "42",
                    "service": "patreon",
                    "title": format!("Post {index}"),
                    "published": 1_700_000_000_i64 - index,
                    "origin": origin,
                    "has_full": has_full,
                    "file": {
                        "name": format!("cover{index}.jpg"),
                        "path": format!("/aa/bb/cover{index}.jpg"),
                    },
                })
            })
            .collect()
    }

    #[tokio::test]
    async fn popular_applies_media_filters_to_server_cards() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/posts/popular"))
            .respond_with(ResponseTemplate::new(200).set_body_string(popular_html()))
            .mount(&server)
            .await;
        for (id, name, file_path) in [
            ("p1", "image.jpg", "/aa/bb/image.jpg"),
            ("p2", "clip.mp4", "/aa/bb/clip.mp4"),
        ] {
            Mock::given(method("GET"))
                .and(path(format!("/api/v1/patreon/user/42/post/{id}")))
                .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                    "id": id,
                    "user": "42",
                    "service": "patreon",
                    "title": name,
                    "attachments": [{"name": name, "path": file_path}],
                })))
                .mount(&server)
                .await;
        }
        Mock::given(method("GET"))
            .and(path("/api/v1/patreon/user/42/post/p3"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "id": "p3",
                "user": "42",
                "service": "patreon",
                "title": "Text post",
                "content": "",
            })))
            .mount(&server)
            .await;

        let state = state_with_api(&server.uri());
        state.settings.write().unwrap().media_filter = MediaFilter::FilesOnly;
        let files_only = PostService::new(state.clone())
            .popular(0, None)
            .await
            .unwrap();
        assert_eq!(files_only.items.len(), 1);
        assert_eq!(files_only.items[0].id, "p2");
        assert_eq!(files_only.items[0].media_kinds, vec![MediaKind::Video]);

        state.settings.write().unwrap().media_filter = MediaFilter::FilesAndPictures;
        let pictures = PostService::new(state).popular(0, None).await.unwrap();
        let ids: Vec<&str> = pictures.items.iter().map(|post| post.id.as_str()).collect();
        assert_eq!(ids, vec!["p1", "p2"]);
    }

    #[tokio::test]
    async fn oldest_cursor_returns_full_windows_and_the_oldest_post() {
        let server = MockServer::start().await;
        for (offset, count) in [(0, 50), (50, 1), (100, 0)] {
            let mock = Mock::given(method("GET")).and(path("/api/v1/patreon/user/42"));
            let mock = if offset == 0 {
                mock.and(query_param_is_missing("o"))
            } else {
                mock.and(query_param("o", offset.to_string()))
            };
            mock.respond_with(ResponseTemplate::new(200).set_body_json(feed_page(offset, count)))
                .mount(&server)
                .await;
        }

        let service = PostService::new(state_with_api(&server.uri()));
        let first = service
            .creator_posts("patreon", "42", -1, None, Some("oldest"), None)
            .await
            .unwrap();
        assert_eq!(first.offset, 1);
        assert!(first.has_more);
        assert_eq!(first.items.len(), 50);
        assert_eq!(first.items.first().unwrap().id, "p050");
        assert_eq!(first.items.last().unwrap().id, "p001");

        let second = service
            .creator_posts("patreon", "42", first.offset, None, Some("oldest"), None)
            .await
            .unwrap();
        assert_eq!(second.offset, 0);
        assert!(!second.has_more);
        assert_eq!(second.items.len(), 1);
        assert_eq!(second.items[0].id, "p000");
    }

    #[tokio::test]
    async fn oldest_first_page_keeps_global_filtered_windows_for_the_client() {
        let server = MockServer::start().await;
        for (offset, count, origin, has_full) in [
            (0, 50, "import", true),
            (50, 50, "kemono", false),
            (100, 0, "import", true),
        ] {
            let mock = Mock::given(method("GET")).and(path("/api/v1/patreon/user/42"));
            let mock = if offset == 0 {
                mock.and(query_param_is_missing("o"))
            } else {
                mock.and(query_param("o", offset.to_string()))
            };
            mock.respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(feed_page_with_origin(offset, count, origin, has_full)),
            )
            .mount(&server)
            .await;
        }

        let state = state_with_api(&server.uri());
        state.settings.write().unwrap().hide_unavailable_posts = true;
        let page = PostService::new(state)
            .creator_posts("patreon", "42", -1, None, Some("oldest"), None)
            .await
            .unwrap();

        // The global unavailable filter stays out of the creator feed so the
        // client can apply the creator's effective override.
        assert_eq!(page.offset, 50);
        assert!(page.has_more);
        assert_eq!(page.items.len(), 50);
        assert_eq!(page.items.first().unwrap().id, "p099");
        assert_eq!(page.items.last().unwrap().id, "p050");
    }

    fn media_attachment(url: &str, kind: MediaKind) -> Attachment {
        Attachment {
            url: url.into(),
            path: url.into(),
            download_url: url.into(),
            kind,
            ..Default::default()
        }
    }

    #[test]
    fn scan_resolution_targets_cloud_links_only() {
        let needs =
            |url: &str, kind: MediaKind| media_attachment(url, kind).needs_kind_resolution();
        assert!(needs(
            "https://mega.nz/file/cH51DYDR#qH7QOfRcM-7N9riZWdSjsRq5VDTLfIhThx1capgVA30",
            MediaKind::Video,
        ));
        assert!(needs(
            "https://mega.nz/folder/RBA1wbzZ#9JumpYIWHYvgZ0RyL6wIBQ",
            MediaKind::Other,
        ));
        assert!(needs(
            "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz",
            MediaKind::Other,
        ));
        assert!(needs(
            "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view",
            MediaKind::Other,
        ));
        assert!(needs(
            "https://drive.proton.me/urls/abc#pw",
            MediaKind::Other,
        ));
        assert!(needs(
            "https://www.dropbox.com/s/abc/clip",
            MediaKind::Other,
        ));
        assert!(needs(
            "https://cloud.example.com/s/abcdef123456",
            MediaKind::Other,
        ));
        assert!(!needs(
            "https://cloud.example.com/s/abcdef123456?path=%2Fclip.mp4",
            MediaKind::Video,
        ));
        assert!(!needs(
            "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view",
            MediaKind::Image,
        ));
        assert!(!needs(
            "https://file.pawchive.pw/data/aa/clip.mp4",
            MediaKind::Video,
        ));

        let mut locked = media_attachment(
            "https://mega.nz/file/cH51DYDR#qH7QOfRcM-7N9riZWdSjsRq5VDTLfIhThx1capgVA30",
            MediaKind::Video,
        );
        locked.locked = true;
        assert!(!locked.needs_kind_resolution());
    }

    #[test]
    fn oldest_pages_walk_backwards_in_full_windows() {
        assert_eq!(oldest_page_window(351), (301, 351));
        assert_eq!(oldest_page_window(301), (251, 301));
        assert_eq!(oldest_page_window(50), (0, 50));
        assert_eq!(oldest_page_window(1), (0, 1));
        assert_eq!(oldest_page_window(0), (0, 0));
        assert_eq!(oldest_page_window(-1), (0, 0));
    }

    #[test]
    fn oldest_windows_read_the_newest_first_pages_that_contain_them() {
        assert_eq!(range_page_offsets(301, 351), [300, 350]);
        assert_eq!(range_page_offsets(251, 301), [250, 300]);
        assert_eq!(range_page_offsets(100, 150), [100]);
        assert_eq!(range_page_offsets(1, 51), [0, 50]);
        assert_eq!(range_page_offsets(0, 50), [0]);
        assert!(range_page_offsets(10, 10).is_empty());
    }

    #[test]
    fn sorts_creator_posts_oldest_first() {
        let post = |id: &str, published: Option<i64>, added: Option<i64>| PostSummary {
            id: id.into(),
            published,
            added,
            ..Default::default()
        };
        let mut posts = vec![
            post("new", Some(300), None),
            post("undated", None, None),
            post("old-added", None, Some(100)),
            post("old-published", Some(100), Some(200)),
        ];

        sort_post_summaries_oldest(&mut posts);

        assert_eq!(
            posts
                .iter()
                .map(|post| post.id.as_str())
                .collect::<Vec<_>>(),
            ["undated", "old-added", "old-published", "new"]
        );
    }

    #[test]
    fn marks_only_missing_and_unavailable_provider_files() {
        assert!(marks_attachment_unavailable(&AppError::NotFound));
        assert!(marks_attachment_unavailable(&AppError::Unavailable(
            "gone".into()
        )));
        assert!(!marks_attachment_unavailable(&AppError::Network(
            "offline".into()
        )));
        assert!(!marks_attachment_unavailable(&AppError::PasswordRequired {
            provider: "MEGA",
            url: "https://mega.nz/file/x".into(),
            rejected: false,
        }));
    }
}
