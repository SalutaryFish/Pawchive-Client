use crate::app::state::AppState;
use crate::features::posts::summary::creator_lookup_blocking;
use crate::shared::config::PAGE_SIZE;
use crate::shared::error::AppResult;
use crate::shared::models::{MediaKind, PostSummary, SearchPage};
use crate::shared::security::{validate_search_query, validate_service};
use crate::shared::task::blocking;
use std::sync::Arc;

/// Archive search with local service/media filtering, relevance scoring and
/// creator suggestions.
pub(crate) struct SearchService {
    state: AppState,
}

impl SearchService {
    pub(crate) fn new(state: AppState) -> Self {
        Self { state }
    }

    pub(crate) async fn search(
        &self,
        query: String,
        offset: i64,
        service: Option<String>,
        media: Option<Vec<String>>,
        sort: Option<String>,
        request_id: Option<&str>,
    ) -> AppResult<SearchPage> {
        let query = validate_search_query(&query)?;
        let sort = sort.unwrap_or_else(|| "relevance".into());
        let service = service
            .filter(|s| !s.trim().is_empty())
            .map(|service| validate_service(&service))
            .transpose()?;
        let media_filter: Vec<MediaKind> = media
            .unwrap_or_default()
            .iter()
            .filter_map(|value| MediaKind::from_str_value(value))
            .collect();

        let token = request_id.map(|id| self.state.register_cancel(id));
        let posts_result = self
            .state
            .api
            .recent_posts(offset, Some(&query), token.as_ref())
            .await;
        if let Some(id) = request_id {
            self.state.finish_cancel(id);
        }
        let raw_posts = posts_result?;
        let has_more = raw_posts.len() as i64 >= PAGE_SIZE;

        let mut limitations = Vec::new();
        let content_settings = self.state.settings();
        let show_filtered = content_settings.shows_filtered_posts_general();
        let mut filtered: Vec<PostSummary> = {
            let names = creator_lookup_blocking(Arc::clone(&self.state.db), &raw_posts).await;
            raw_posts
                .iter()
                .filter(|post| {
                    service
                        .as_deref()
                        .map(|s| post.service.eq_ignore_ascii_case(s))
                        .unwrap_or(true)
                })
                .filter(|post| {
                    if media_filter.is_empty() {
                        return true;
                    }
                    post.all_files_including_direct().iter().any(|file| {
                        file.has_real_source()
                            && media_filter
                                .contains(&crate::shared::models::media_kind_for_file(file))
                    })
                })
                .filter_map(|post| {
                    if crate::features::posts::filters::is_creator_blocked(
                        &post.service,
                        &post.user,
                        &content_settings,
                    ) {
                        return None;
                    }
                    let creator_name = names
                        .get(&(post.service.clone(), post.user.clone()))
                        .cloned();
                    let hidden = crate::features::posts::filters::is_hidden(
                        post,
                        creator_name.as_deref(),
                        &content_settings,
                    );
                    if hidden && !show_filtered {
                        return None;
                    }
                    let mut summary = PostSummary::from_post(&self.state.cfg, post, creator_name);
                    summary.filtered_out = hidden;
                    Some(summary)
                })
                .collect()
        };

        let lower = query.to_lowercase();
        crate::features::search::ranking::sort_results(&mut filtered, &sort, &lower);

        if service.is_some() {
            limitations.push(
                "Service filtering is applied locally to each page; the archive search has no service parameter."
                    .to_string(),
            );
        }
        if !media_filter.is_empty() {
            limitations.push(
                "Media-type filtering is applied locally to the current page, so matching posts on later pages may not appear yet."
                    .to_string(),
            );
        }
        let creators = {
            let db = Arc::clone(&self.state.db);
            let q = query.clone();
            // Apply the service refine control to creator suggestions too;
            // only filtering the posts half was inconsistent. Blocked creators
            // are excluded in SQL, matching the directory.
            let blocked: Vec<(String, String)> = self
                .state
                .settings()
                .blocked_creators
                .iter()
                .map(|blocked| (blocked.service.clone(), blocked.id.clone()))
                .collect();
            blocking(move || db.query_creators(&q, service.as_deref(), "popular", 0, 12, &blocked))
                .await?
                .0
        };

        Ok(SearchPage {
            posts: filtered,
            creators,
            offset,
            has_more,
            query,
            limitations,
        })
    }
}
