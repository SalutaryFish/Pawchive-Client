use crate::app::state::AppState;
use crate::features::account::service::AccountService;
use crate::features::creators::service::CreatorService;
use crate::features::downloads::service::DownloadService;
use crate::features::library::service::LibraryService;
use crate::features::media::service::{MediaDimensions, MediaService, ResolvedMediaInfo};
use crate::features::posts::service::PostService;
use crate::features::search::service::SearchService;
use crate::features::settings::service::SettingsService;
use crate::features::updates::service::{UpdateInfo, UpdateService};
use crate::shared::config::PawchiveConfig;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{
    AccountState, Announcement, AppSettings, Attachment, Comment, CreatorDownloadRequest,
    CreatorDownloadResult, CreatorFilterSnapshot, CreatorIndexStatus, CreatorPage, CreatorProfile,
    CreatorSummary, DownloadRecord, DownloadRequest, FavoriteCreatorSnapshot, LibraryBackup,
    LibraryRestored, PlaybackProgress, Playlist, PlaylistItem, PostDetail, PostPage, PostSummary,
    Revision, ScheduleBackup, SearchPage, SettingsBundle,
};
use crate::shared::task::blocking;
use std::collections::BTreeMap;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

fn st(state: &State<'_, AppState>) -> AppState {
    state.inner().clone()
}

/* ------------------------------- settings ------------------------------- */

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> AppResult<AppSettings> {
    Ok(SettingsService::new(st(&state)).current())
}

#[tauri::command]
pub async fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: AppSettings,
) -> AppResult<AppSettings> {
    let app_state = st(&state);
    let saved = SettingsService::new(app_state.clone())
        .save(settings)
        .await?;
    crate::infra::downloads::refresh_background(&app_state, &app);
    Ok(saved)
}

#[tauri::command]
pub async fn export_settings_bundle(
    state: State<'_, AppState>,
    settings: AppSettings,
    creator_filters: BTreeMap<String, CreatorFilterSnapshot>,
    include_creator_filters: Option<bool>,
    include_favorites: bool,
    library_schedules: Option<Vec<ScheduleBackup>>,
    path: Option<String>,
) -> AppResult<String> {
    SettingsService::new(st(&state))
        .export_bundle(
            settings,
            creator_filters,
            include_creator_filters,
            include_favorites,
            library_schedules,
            path,
        )
        .await
}

#[tauri::command]
pub async fn parse_settings_bundle(
    state: State<'_, AppState>,
    contents: String,
) -> AppResult<SettingsBundle> {
    SettingsService::new(st(&state))
        .parse_bundle(contents)
        .await
}

#[tauri::command]
pub async fn restore_library_backup(
    state: State<'_, AppState>,
    library: LibraryBackup,
) -> AppResult<LibraryRestored> {
    SettingsService::new(st(&state))
        .restore_library(library)
        .await
}

#[tauri::command]
pub async fn restore_favorite_creators(
    state: State<'_, AppState>,
    favorites: Vec<FavoriteCreatorSnapshot>,
) -> AppResult<usize> {
    SettingsService::new(st(&state))
        .restore_favorites(favorites)
        .await
}

#[tauri::command]
pub fn get_config(state: State<'_, AppState>) -> PawchiveConfig {
    tracing::debug!("frontend requested configuration");
    state.cfg.clone()
}

#[tauri::command]
pub async fn check_for_update(state: State<'_, AppState>) -> AppResult<UpdateInfo> {
    UpdateService::new(st(&state)).check().await
}

#[tauri::command]
pub fn open_external(app: AppHandle, url: String) -> AppResult<()> {
    let url = crate::shared::security::validate_external_url(&url)?;
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|e| AppError::Io(format!("could not open the link: {e}")))
}

#[tauri::command]
pub fn request_notification_permission(app: AppHandle) {
    crate::infra::downloads::request_notification_permission(&app);
}

/// Hide or restore the iOS status bar while the player is immersive.
///
/// The generated iOS project sets `UIViewControllerBasedStatusBarAppearance`
/// to `false`, so the app-level status bar state is authoritative.
#[tauri::command]
pub fn set_status_bar_hidden(app: tauri::AppHandle, hidden: bool) -> AppResult<()> {
    #[cfg(target_os = "ios")]
    {
        app.run_on_main_thread(move || {
            use objc2::MainThreadMarker;
            use objc2_ui_kit::UIApplication;

            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let application = UIApplication::sharedApplication(mtm);
            #[allow(deprecated)]
            application.setStatusBarHidden_animated(hidden, false);
        })
        .map_err(|error| AppError::Internal(error.to_string()))?;
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, hidden);
    }
    Ok(())
}

/* ------------------------------- creators ------------------------------- */

#[tauri::command]
pub async fn sync_creators(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: Option<String>,
) -> AppResult<i64> {
    CreatorService::new(st(&state))
        .sync(&app, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn get_creator_count(state: State<'_, AppState>) -> AppResult<i64> {
    CreatorService::new(st(&state)).count().await
}

#[tauri::command]
pub async fn get_creator_index_status(state: State<'_, AppState>) -> AppResult<CreatorIndexStatus> {
    CreatorService::new(st(&state)).status().await
}

#[tauri::command]
pub async fn list_creators(
    state: State<'_, AppState>,
    query: Option<String>,
    service: Option<String>,
    sort: Option<String>,
    offset: Option<i64>,
    limit: Option<i64>,
) -> AppResult<CreatorPage> {
    CreatorService::new(st(&state))
        .list(query.unwrap_or_default(), service, sort, offset, limit)
        .await
}

#[tauri::command]
pub async fn get_creator(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
) -> AppResult<Option<CreatorSummary>> {
    CreatorService::new(st(&state))
        .get(&service, &creator_id)
        .await
}

#[tauri::command]
pub async fn get_creator_profile(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    request_id: Option<String>,
) -> AppResult<CreatorProfile> {
    CreatorService::new(st(&state))
        .profile(&service, &creator_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn get_creator_links(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    request_id: Option<String>,
) -> AppResult<Vec<CreatorProfile>> {
    CreatorService::new(st(&state))
        .links(&service, &creator_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn get_creator_announcements(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    request_id: Option<String>,
) -> AppResult<Vec<Announcement>> {
    CreatorService::new(st(&state))
        .announcements(&service, &creator_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn get_creator_posts(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    offset: Option<i64>,
    query: Option<String>,
    sort: Option<String>,
    request_id: Option<String>,
) -> AppResult<PostPage> {
    let query = query.filter(|value| !value.trim().is_empty());
    PostService::new(st(&state))
        .creator_posts(
            &service,
            &creator_id,
            offset.unwrap_or(0),
            query.as_deref(),
            sort.as_deref(),
            request_id.as_deref(),
        )
        .await
}

#[tauri::command]
pub async fn get_creator_download_posts(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    offset: Option<i64>,
    request_id: Option<String>,
) -> AppResult<PostPage> {
    PostService::new(st(&state))
        .creator_download_posts(
            &service,
            &creator_id,
            offset.unwrap_or(0),
            request_id.as_deref(),
        )
        .await
}

#[tauri::command]
pub async fn get_similar_creators(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    request_id: Option<String>,
) -> AppResult<Vec<CreatorSummary>> {
    CreatorService::new(st(&state))
        .similar(&service, &creator_id, request_id.as_deref())
        .await
}

/* --------------------------------- posts -------------------------------- */

#[tauri::command]
pub async fn get_recent_posts(
    state: State<'_, AppState>,
    offset: Option<i64>,
    request_id: Option<String>,
) -> AppResult<PostPage> {
    PostService::new(st(&state))
        .recent(offset.unwrap_or(0), request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn get_post_summary(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    post_id: String,
    resolve_drive_info: Option<bool>,
    request_id: Option<String>,
) -> AppResult<PostSummary> {
    state
        .cancellable(
            request_id,
            PostService::new(st(&state)).summary(
                &service,
                &creator_id,
                &post_id,
                resolve_drive_info.unwrap_or(false),
            ),
        )
        .await
}

#[tauri::command]
pub async fn get_post(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    post_id: String,
    request_id: Option<String>,
) -> AppResult<PostDetail> {
    PostService::new(st(&state))
        .detail(&service, &creator_id, &post_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn resolve_post_attachments(
    state: State<'_, AppState>,
    request_id: Option<String>,
    attachments: Vec<Attachment>,
    service: Option<String>,
    creator_id: Option<String>,
    post_id: Option<String>,
) -> AppResult<Vec<Attachment>> {
    let cache_key = match (service, creator_id, post_id) {
        (Some(service), Some(creator_id), Some(post_id)) => Some((
            crate::shared::security::validate_service(&service)?,
            crate::shared::security::validate_id(&creator_id, "creator id")?,
            crate::shared::security::validate_id(&post_id, "post id")?,
        )),
        _ => None,
    };
    state
        .cancellable(
            request_id,
            PostService::new(st(&state)).resolve_attachments(
                attachments,
                cache_key.as_ref().map(|(service, creator_id, post_id)| {
                    (service.as_str(), creator_id.as_str(), post_id.as_str())
                }),
            ),
        )
        .await
}

#[tauri::command]
pub async fn get_post_comments(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    post_id: String,
    request_id: Option<String>,
) -> AppResult<Vec<Comment>> {
    PostService::new(st(&state))
        .comments(&service, &creator_id, &post_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn get_post_revisions(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    post_id: String,
    request_id: Option<String>,
) -> AppResult<Vec<Revision>> {
    PostService::new(st(&state))
        .revisions(&service, &creator_id, &post_id, request_id.as_deref())
        .await
}

#[tauri::command]
pub async fn get_popular_posts(
    state: State<'_, AppState>,
    offset: Option<i64>,
    request_id: Option<String>,
) -> AppResult<PostPage> {
    PostService::new(st(&state))
        .popular(offset.unwrap_or(0), request_id.as_deref())
        .await
}

/* --------------------------------- search ------------------------------- */

#[tauri::command]
pub async fn search_all(
    state: State<'_, AppState>,
    query: String,
    offset: Option<i64>,
    service: Option<String>,
    media: Option<Vec<String>>,
    sort: Option<String>,
    request_id: Option<String>,
) -> AppResult<SearchPage> {
    SearchService::new(st(&state))
        .search(
            query,
            offset.unwrap_or(0),
            service,
            media,
            sort,
            request_id.as_deref(),
        )
        .await
}

#[tauri::command]
pub fn cancel_request(state: State<'_, AppState>, request_id: String) -> bool {
    state.cancel_request(&request_id)
}

/* ------------------------------ favorites ------------------------------ */

#[tauri::command]
pub async fn list_favorite_creators(state: State<'_, AppState>) -> AppResult<Vec<CreatorSummary>> {
    LibraryService::new(st(&state)).favorite_creators().await
}

#[tauri::command]
pub async fn set_favorite_creator(
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    name: String,
    public_id: Option<String>,
    favorited: bool,
) -> AppResult<bool> {
    LibraryService::new(st(&state))
        .set_favorite_creator(service, creator_id, name, public_id, favorited)
        .await
}

/* ------------------------------- playlists ------------------------------ */

#[tauri::command]
pub async fn list_playlists(state: State<'_, AppState>) -> AppResult<Vec<Playlist>> {
    LibraryService::new(st(&state)).list_playlists().await
}

#[tauri::command]
pub async fn get_playlist(state: State<'_, AppState>, id: i64) -> AppResult<Playlist> {
    LibraryService::new(st(&state)).get_playlist(id).await
}

#[tauri::command]
pub async fn create_playlist(
    state: State<'_, AppState>,
    name: String,
    description: Option<String>,
) -> AppResult<Playlist> {
    LibraryService::new(st(&state))
        .create_playlist(name, description)
        .await
}

#[tauri::command]
pub async fn rename_playlist(
    state: State<'_, AppState>,
    id: i64,
    name: String,
    description: Option<String>,
) -> AppResult<()> {
    LibraryService::new(st(&state))
        .rename_playlist(id, name, description)
        .await
}

#[tauri::command]
pub async fn delete_playlist(state: State<'_, AppState>, id: i64) -> AppResult<()> {
    LibraryService::new(st(&state)).delete_playlist(id).await
}

#[tauri::command]
pub async fn list_playlist_items(
    app: AppHandle,
    state: State<'_, AppState>,
    playlist_id: i64,
) -> AppResult<Vec<PlaylistItem>> {
    LibraryService::new(st(&state))
        .list_playlist_items(playlist_id, Some(app))
        .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn add_playlist_item(
    state: State<'_, AppState>,
    playlist_id: i64,
    service: String,
    creator_id: String,
    post_id: String,
    media_path: String,
    media_url: String,
    title: String,
    creator_name: String,
    thumbnail_url: Option<String>,
    media_kind: String,
) -> AppResult<PlaylistItem> {
    LibraryService::new(st(&state))
        .add_playlist_item(
            playlist_id,
            service,
            creator_id,
            post_id,
            media_path,
            media_url,
            title,
            creator_name,
            thumbnail_url,
            media_kind,
        )
        .await
}

#[tauri::command]
pub async fn remove_playlist_item(state: State<'_, AppState>, id: i64) -> AppResult<()> {
    LibraryService::new(st(&state))
        .remove_playlist_item(id)
        .await
}

#[tauri::command]
pub async fn reorder_playlist_items(
    state: State<'_, AppState>,
    playlist_id: i64,
    item_ids: Vec<i64>,
) -> AppResult<()> {
    LibraryService::new(st(&state))
        .reorder_playlist_items(playlist_id, item_ids)
        .await
}

/* ------------------------------- downloads ------------------------------ */

#[tauri::command]
pub async fn start_download(
    app: AppHandle,
    state: State<'_, AppState>,
    request: DownloadRequest,
) -> AppResult<DownloadRecord> {
    DownloadService::new(st(&state)).start(&app, request).await
}

#[tauri::command]
pub async fn download_post(
    app: AppHandle,
    state: State<'_, AppState>,
    service: String,
    creator_id: String,
    post_id: String,
) -> AppResult<u64> {
    DownloadService::new(st(&state))
        .download_post(&app, &service, &creator_id, &post_id)
        .await
}

#[tauri::command]
pub async fn download_playlist(
    app: AppHandle,
    state: State<'_, AppState>,
    playlist_id: i64,
) -> AppResult<u64> {
    DownloadService::new(st(&state))
        .download_playlist(&app, playlist_id)
        .await
}

#[tauri::command]
pub async fn download_creator_posts(
    app: AppHandle,
    state: State<'_, AppState>,
    request: CreatorDownloadRequest,
) -> AppResult<CreatorDownloadResult> {
    DownloadService::new(st(&state))
        .download_creator_posts(&app, request)
        .await
}

#[tauri::command]
pub fn arm_download_wake(state: State<'_, AppState>, at: Option<i64>) -> AppResult<()> {
    DownloadService::new(st(&state)).arm_wake(at)
}

#[tauri::command]
pub async fn pause_download(state: State<'_, AppState>, id: String) -> AppResult<()> {
    DownloadService::new(st(&state)).pause(&id).await
}

#[tauri::command]
pub fn prioritize_download(state: State<'_, AppState>, id: String) -> AppResult<()> {
    DownloadService::new(st(&state)).prioritize(&id)
}

#[tauri::command]
pub async fn download_concurrency(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> AppResult<usize> {
    DownloadService::new(st(&state)).concurrency(limit).await
}

#[tauri::command]
pub async fn list_archive(
    state: State<'_, AppState>,
    id: String,
) -> AppResult<crate::infra::archives::ArchiveListing> {
    DownloadService::new(st(&state)).list_archive(&id).await
}

#[tauri::command]
pub async fn extract_archive(
    state: State<'_, AppState>,
    id: String,
) -> AppResult<crate::infra::archives::ArchiveListing> {
    DownloadService::new(st(&state)).extract_archive(&id).await
}

#[tauri::command]
pub async fn auto_extract_archives(
    state: State<'_, AppState>,
    enabled: Option<bool>,
) -> AppResult<bool> {
    DownloadService::new(st(&state))
        .auto_extract_archives(enabled)
        .await
}

#[tauri::command]
pub async fn cancel_download(state: State<'_, AppState>, id: String) -> AppResult<()> {
    DownloadService::new(st(&state)).cancel(&id).await
}

#[tauri::command]
pub async fn delete_download(state: State<'_, AppState>, id: String) -> AppResult<()> {
    DownloadService::new(st(&state)).delete(&id).await
}

#[tauri::command]
pub async fn retry_download(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> AppResult<DownloadRecord> {
    DownloadService::new(st(&state)).retry(&app, &id).await
}

#[tauri::command]
pub async fn clear_completed_downloads(state: State<'_, AppState>) -> AppResult<u64> {
    DownloadService::new(st(&state)).clear_completed().await
}

#[tauri::command]
pub async fn clear_all_downloads(state: State<'_, AppState>) -> AppResult<u64> {
    DownloadService::new(st(&state)).clear_all().await
}

#[tauri::command]
pub async fn list_downloads(
    app: AppHandle,
    active_only: Option<bool>,
    state: State<'_, AppState>,
    offline: Option<bool>,
) -> AppResult<Vec<DownloadRecord>> {
    DownloadService::new(st(&state))
        .list(offline.unwrap_or(false), active_only.unwrap_or(false), app)
        .await
}

#[tauri::command]
pub fn open_downloads_folder(state: State<'_, AppState>) -> AppResult<()> {
    DownloadService::new(st(&state)).open_folder()
}

/* -------------------------------- account ------------------------------- */

#[tauri::command]
pub async fn login(
    state: State<'_, AppState>,
    username: String,
    password: String,
    remember: Option<bool>,
) -> AppResult<AccountState> {
    AccountService::new(st(&state))
        .login(username, password, remember)
        .await
}

#[tauri::command]
pub fn get_account_state(state: State<'_, AppState>) -> AccountState {
    AccountService::new(st(&state)).state()
}

#[tauri::command]
pub fn logout(state: State<'_, AppState>) -> AppResult<AccountState> {
    AccountService::new(st(&state)).logout()
}

#[tauri::command]
pub async fn sync_account_favorites(state: State<'_, AppState>) -> AppResult<u64> {
    AccountService::new(st(&state)).sync_favorites().await
}

/* ------------------------------- playback ------------------------------- */

#[tauri::command]
pub async fn save_progress(
    state: State<'_, AppState>,
    progress: PlaybackProgress,
) -> AppResult<()> {
    let st = st(&state);
    blocking(move || st.db.save_progress(&progress)).await
}

#[tauri::command]
pub async fn get_progress(
    state: State<'_, AppState>,
    file_path: String,
) -> AppResult<Option<PlaybackProgress>> {
    let st = st(&state);
    blocking(move || st.db.get_progress(&file_path)).await
}

#[cfg(mobile)]
#[tauri::command]
pub async fn open_in_vlc(
    state: State<'_, AppState>,
    url: String,
    local_path: Option<String>,
    audio: bool,
) -> AppResult<()> {
    MediaService::new(st(&state))
        .open_in_vlc(url, local_path, audio)
        .await
}

#[tauri::command]
pub async fn resolve_media(
    state: State<'_, AppState>,
    url: String,
    refresh: Option<bool>,
    request_id: Option<String>,
    cache_playback: Option<bool>,
) -> AppResult<ResolvedMediaInfo> {
    let service = MediaService::new(st(&state));
    state
        .cancellable(
            request_id,
            service.resolve(
                &url,
                refresh.unwrap_or(false),
                cache_playback.unwrap_or(false),
            ),
        )
        .await
}

#[tauri::command]
pub async fn set_provider_password(
    state: State<'_, AppState>,
    url: String,
    password: String,
    remember: bool,
) -> AppResult<()> {
    let st = st(&state);
    let cache_state = st.clone();
    let key = crate::infra::providers::password_key(&url)
        .ok_or_else(|| AppError::Validation("this link does not use a provider password".into()))?;
    blocking(move || st.passwords.set(&key, &password, remember)).await?;
    cache_state.remote.clear_nextcloud_cache(&url).await;
    Ok(())
}

#[tauri::command]
pub async fn forget_provider_password(state: State<'_, AppState>, url: String) -> AppResult<()> {
    let st = st(&state);
    let cache_state = st.clone();
    let key = crate::infra::providers::password_key(&url)
        .ok_or_else(|| AppError::Validation("this link does not use a provider password".into()))?;
    blocking(move || st.passwords.forget(&key)).await?;
    cache_state.remote.clear_nextcloud_cache(&url).await;
    Ok(())
}

#[tauri::command]
pub async fn unlock_provider_link(state: State<'_, AppState>, url: String) -> AppResult<()> {
    let st = st(&state);
    if crate::infra::providers::proton::is_proton_url(&url) {
        return st.proton.unlock(&url).await;
    }
    if crate::infra::providers::mega::password_key(&url).is_some() {
        return st.mega.unlock(&url).await;
    }
    if crate::infra::providers::remote::nextcloud::password_key(&url).is_some() {
        return st.remote.unlock_nextcloud(&url).await;
    }
    Ok(())
}

#[tauri::command]
pub fn validate_media(state: State<'_, AppState>, url: String) -> AppResult<String> {
    let st = st(&state);
    crate::infra::media::validate_media_url(&st.cfg, &url).map(|url| url.to_string())
}

#[tauri::command]
pub async fn get_cached_media_url(
    state: State<'_, AppState>,
    url: String,
) -> AppResult<Option<String>> {
    let st = st(&state);
    crate::infra::media_cache::cached_url(&st, &url).await
}

#[tauri::command]
pub async fn cache_media(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    request_id: Option<String>,
) -> AppResult<String> {
    let st = st(&state);
    let token = request_id.as_deref().map(|id| st.register_cancel(id));
    let result =
        crate::infra::media_cache::cache_media(&app, &st, &url, request_id.clone(), token.as_ref())
            .await;
    if let Some(id) = request_id.as_deref() {
        st.finish_cancel(id);
    }
    result
}

#[tauri::command]
pub fn report_media_buffer(state: State<'_, AppState>, url: String, seconds: u8) -> AppResult<()> {
    state.media_server.report_buffer(&url, seconds);
    Ok(())
}

#[tauri::command]
pub fn set_active_media(state: State<'_, AppState>, urls: Vec<String>) -> AppResult<()> {
    MediaService::new(st(&state)).set_active_media(&urls)
}

#[tauri::command]
pub async fn clear_media_cache(state: State<'_, AppState>) -> AppResult<u64> {
    let st = st(&state);
    crate::infra::media_cache::clear(&st).await
}

#[tauri::command]
pub fn can_transcode() -> bool {
    crate::infra::transcode::ffmpeg_path().is_some()
}

#[tauri::command]
pub async fn transcode_media(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    request_id: Option<String>,
) -> AppResult<String> {
    let st = st(&state);
    let token = request_id.as_deref().map(|id| st.register_cancel(id));
    let result = crate::infra::transcode::transcode_media(
        &app,
        &st,
        &url,
        request_id.clone(),
        token.as_ref(),
    )
    .await;
    if let Some(id) = request_id.as_deref() {
        st.finish_cancel(id);
    }
    result
}

#[tauri::command]
pub async fn get_image_dimensions(
    state: State<'_, AppState>,
    url: String,
    request_id: Option<String>,
    local_path: Option<String>,
) -> AppResult<Option<MediaDimensions>> {
    let service = MediaService::new(st(&state));
    state
        .cancellable(request_id, async {
            match local_path {
                Some(path) => service.local_dimensions(path).await,
                None => service.image_dimensions(&url).await,
            }
        })
        .await
}

#[tauri::command]
pub async fn get_media_size(
    state: State<'_, AppState>,
    url: String,
    request_id: Option<String>,
) -> AppResult<Option<u64>> {
    let service = MediaService::new(st(&state));
    state.cancellable(request_id, service.size(&url)).await
}

#[tauri::command]
pub fn local_media_url(state: State<'_, AppState>, path: String) -> AppResult<String> {
    let st = st(&state);
    let root = st
        .download_dir()
        .canonicalize()
        .map_err(|error| AppError::Io(format!("could not read download folder: {error}")))?;
    // The iOS app container can move between installs, so a path saved in the
    // player queue can be stale even though the file still exists under the
    // current root. Resolve through the relocation fallback instead of
    // failing the playback outright.
    let file = crate::infra::downloads::local_media_file(&root, std::path::Path::new(&path))?;
    Ok(st.media_server.url_for(&file))
}

#[tauri::command]
pub async fn read_subtitle(path: String) -> AppResult<String> {
    blocking(move || crate::infra::media::read_subtitle(&path)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::posts::summary::build_post_page;
    use crate::infra::pawchive_api::ApiClient;
    use crate::infra::sqlite::Db;
    use crate::shared::config::{NetworkSettings, PawchiveConfig};
    use crate::shared::models::Post;
    use std::sync::{Arc, Mutex, RwLock};

    fn test_state(settings: AppSettings) -> AppState {
        let cfg = PawchiveConfig::default();
        let api = ApiClient::new(cfg.clone(), NetworkSettings::default()).unwrap();
        AppState {
            db: Arc::new(Db::open_in_memory().unwrap()),
            api,
            cfg,
            settings: Arc::new(RwLock::new(settings)),
            cancellations: Arc::new(Mutex::new(Default::default())),
            downloads: Arc::new(Mutex::new(Default::default())),
            download_gate: Arc::new(crate::infra::downloads::DownloadGate::new(1)),
            http: reqwest::Client::new(),
            mega: crate::infra::providers::mega::MegaResolver::new(reqwest::Client::new()),
            proton: Arc::new(crate::infra::providers::proton::ProtonResolver::new()),
            passwords: Arc::new(crate::infra::provider_passwords::ProviderPasswords::in_memory()),
            remote: std::sync::Arc::new(crate::infra::providers::remote::RemoteResolver::new(
                reqwest::Client::new(),
            )),
            app_data_dir: std::env::temp_dir(),
            default_download_dir: std::env::temp_dir(),
            media_server: crate::infra::local_http::LocalMediaServer::test_instance(),
            post_media_cache: Arc::new(Default::default()),
            account: Arc::new(RwLock::new(None)),
        }
    }

    #[tokio::test]
    async fn closing_a_view_retries_over_budget_pruning_without_another_write() {
        use crate::infra::media_cache::{cache_dir, prune_cache};
        let temp = tempfile::tempdir().unwrap();
        let mut state = test_state(AppSettings {
            media_cache_size_mb: 64,
            ..AppSettings::default()
        });
        state.app_data_dir = temp.path().to_owned();
        let dir = cache_dir(&state);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("movie.mp4");
        std::fs::File::create(&path)
            .unwrap()
            .set_len(65 * 1024 * 1024)
            .unwrap();
        let url = state.media_server.url_for(&path);
        let service = MediaService::new(state.clone());
        service.set_active_media(&[url]).unwrap();
        prune_cache(&dir, 64 * 1024 * 1024, &state.media_server).await;
        assert!(path.exists());
        service.set_active_media(&[]).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(4), async {
            while path.exists() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("released file should be automatically evicted");
    }

    #[test]
    fn keeps_visible_posts_in_the_page() {
        let state = test_state(AppSettings::default());
        let post = Post {
            id: "1".into(),
            user: "2".into(),
            service: "patreon".into(),
            title: "A normal post".into(),
            ..Default::default()
        };
        let page = build_post_page(&state, vec![post], 0, false).unwrap();
        assert_eq!(page.items.len(), 1);
    }

    #[tokio::test]
    async fn attachment_resolution_clears_the_loading_marker() {
        let state = test_state(AppSettings::default());
        let attachment = Attachment {
            name: "image.jpg".into(),
            path: "/aa/bb/image.jpg".into(),
            url: "https://file.pawchive.pw/data/aa/bb/image.jpg".into(),
            download_url: "https://file.pawchive.pw/data/aa/bb/image.jpg".into(),
            thumbnail_url: None,
            kind: crate::shared::models::MediaKind::Image,
            provider: crate::infra::providers::MediaProvider::Pawchive,
            ext: "jpg".into(),
            preview_only: false,
            locked: false,
            resolving: true,
            unavailable: false,
            local_path: None,
        };
        let resolved = PostService::new(state)
            .resolve_attachments(vec![attachment], None)
            .await
            .unwrap();
        assert_eq!(resolved.len(), 1);
        assert!(!resolved[0].resolving);
    }

    #[test]
    fn hides_filtered_posts_in_the_page() {
        let state = test_state(AppSettings {
            hidden_keywords: vec!["spoiler".into()],
            ..Default::default()
        });
        let post = Post {
            id: "1".into(),
            user: "2".into(),
            service: "patreon".into(),
            title: "A spoiler post".into(),
            ..Default::default()
        };
        let page = build_post_page(&state, vec![post.clone()], 0, false).unwrap();
        assert!(page.items.is_empty());

        let creator_page = build_post_page(&state, vec![post], 0, true).unwrap();
        assert_eq!(creator_page.items.len(), 1);
    }

    #[test]
    fn general_feeds_mark_filtered_posts_when_enabled() {
        let state = test_state(AppSettings {
            media_filter: crate::shared::models::MediaFilter::FilesOnly,
            ..Default::default()
        });
        let post = Post {
            id: "1".into(),
            user: "2".into(),
            service: "patreon".into(),
            title: "Text only".into(),
            ..Default::default()
        };

        let hidden = build_post_page(&state, vec![post.clone()], 0, false).unwrap();
        assert!(hidden.items.is_empty());

        state.settings.write().unwrap().show_filtered_posts =
            crate::shared::models::FilteredPostDisplay::General;
        let visible = build_post_page(&state, vec![post], 0, false).unwrap();
        assert_eq!(visible.items.len(), 1);
        assert!(visible.items[0].filtered_out);
    }

    #[test]
    fn creator_pages_leave_media_and_unavailable_filters_to_the_client() {
        let state = test_state(AppSettings {
            media_filter: crate::shared::models::MediaFilter::FilesOnly,
            hide_unavailable_posts: true,
            ..Default::default()
        });
        let post = Post {
            id: "1".into(),
            user: "2".into(),
            service: "patreon".into(),
            title: "Text only".into(),
            ..Default::default()
        };

        let global = build_post_page(&state, vec![post.clone()], 0, false).unwrap();
        assert!(global.items.is_empty());

        let creator_page = build_post_page(&state, vec![post], 0, true).unwrap();
        assert_eq!(creator_page.items.len(), 1);
    }
}
