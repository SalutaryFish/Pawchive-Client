use crate::app::state::AppState;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{AccountSession, AccountState};
use crate::shared::task::blocking;
use reqwest::cookie::CookieStore;
use std::sync::Arc;
use std::time::Duration;

fn account_file(state: &AppState) -> std::path::PathBuf {
    state.app_data_dir.join("account.json")
}

pub(crate) fn session_cookie(header: &str) -> Option<String> {
    header.split(';').find_map(|part| {
        let (name, value) = part.trim().split_once('=')?;
        (name == "session" && !value.is_empty()).then(|| value.to_string())
    })
}

fn save_account(state: &AppState, session: &AccountSession) -> AppResult<()> {
    let path = account_file(state);
    let raw = serde_json::to_string_pretty(session)
        .map_err(|e| AppError::Internal(format!("could not serialize account: {e}")))?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    // Create the temp file owner-only from the start. Writing first and
    // chmodding after leaves the session cookie briefly world-readable.
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temp)?;
        file.write_all(raw.as_bytes())?;
    }
    #[cfg(not(unix))]
    std::fs::write(&temp, raw)?;
    if std::fs::rename(&temp, &path).is_err() {
        // Windows does not replace an existing destination with rename.
        let _ = std::fs::remove_file(&path);
        if let Err(error) = std::fs::rename(&temp, &path) {
            let _ = std::fs::remove_file(&temp);
            return Err(error.into());
        }
    }
    Ok(())
}

/// Pawchive account login, session and favorite synchronization.
pub(crate) struct AccountService {
    state: AppState,
}

impl AccountService {
    pub(crate) fn new(state: AppState) -> Self {
        Self { state }
    }

    pub(crate) fn state(&self) -> AccountState {
        self.state.account_state()
    }

    pub(crate) async fn login(
        &self,
        username: String,
        password: String,
        remember: Option<bool>,
    ) -> AppResult<AccountState> {
        let username = username.trim().to_string();
        // Compare character counts, matching the frontend input maxLength.
        // Byte lengths would reject valid multibyte input the UI accepts.
        if username.is_empty()
            || username.chars().count() > 200
            || password.is_empty()
            || password.chars().count() > 500
        {
            return Err(AppError::Validation("enter a username and password".into()));
        }
        let jar = Arc::new(reqwest::cookie::Jar::default());
        let client = reqwest::Client::builder()
            .user_agent(&self.state.cfg.user_agent)
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(15))
            .cookie_provider(jar.clone())
            .redirect(crate::shared::security::redirect_policy(
                self.state.cfg.allowed_hosts(),
            ))
            .build()
            .map_err(|e| AppError::Internal(format!("could not build login client: {e}")))?;
        let login_url = format!(
            "{}/account/login",
            self.state.cfg.static_base.trim_end_matches('/')
        );
        let response = client
            .post(&login_url)
            .form(&[
                ("username", username.as_str()),
                ("password", password.as_str()),
                ("location", "/"),
            ])
            .send()
            .await
            .map_err(|e| AppError::Network(format!("could not reach Pawchive login: {e}")))?;
        if matches!(
            response.status(),
            reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
        ) {
            return Err(AppError::Unauthorized(
                "the username or password was rejected".into(),
            ));
        }
        if !response.status().is_success() {
            return Err(AppError::Unauthorized(
                "Pawchive did not accept the login".into(),
            ));
        }
        let parsed = url::Url::parse(&login_url)?;
        let header = jar
            .cookies(&parsed)
            .and_then(|value| value.to_str().ok().map(str::to_string));
        let session = header.as_deref().and_then(session_cookie).ok_or_else(|| {
            AppError::Unauthorized("the username or password was rejected".into())
        })?;

        let previous = self.state.account_session();
        self.state.api.set_session(Some(session.clone()));
        if self
            .state
            .api
            .list_account_favorites("artist", None)
            .await
            .is_err()
        {
            self.state
                .api
                .set_session(previous.as_ref().map(|entry| entry.session.clone()));
            return Err(AppError::Unauthorized(
                "the account session could not be verified".into(),
            ));
        }
        let account = AccountSession { username, session };
        let persisted = if remember.unwrap_or(false) {
            save_account(&self.state, &account)
        } else {
            let path = account_file(&self.state);
            if path.exists() {
                std::fs::remove_file(path).map_err(AppError::from)
            } else {
                Ok(())
            }
        };
        if let Err(error) = persisted {
            self.state
                .api
                .set_session(previous.as_ref().map(|entry| entry.session.clone()));
            return Err(error);
        }
        self.state.set_account(Some(account));
        Ok(self.state.account_state())
    }

    pub(crate) fn logout(&self) -> AppResult<AccountState> {
        let path = account_file(&self.state);
        if path.exists() {
            std::fs::remove_file(path)?;
        }
        self.state.api.set_session(None);
        self.state.set_account(None);
        Ok(AccountState::default())
    }

    pub(crate) async fn sync_favorites(&self) -> AppResult<u64> {
        if self.state.account_session().is_none() {
            return Err(AppError::Unauthorized("log in to sync favorites".into()));
        }
        let favorites = self
            .state
            .api
            .list_account_favorites("artist", None)
            .await?;
        let db = Arc::clone(&self.state.db);
        let count = favorites.len() as u64;
        blocking(move || {
            for creator in &favorites {
                db.set_favorite_creator(
                    &creator.service,
                    &creator.id,
                    &creator.name,
                    creator.public_id.as_deref(),
                    true,
                )?;
            }
            Ok(())
        })
        .await?;
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::local_http::LocalMediaServer;
    use crate::infra::pawchive_api::ApiClient;
    use crate::infra::sqlite::Db;
    use crate::shared::config::{NetworkSettings, PawchiveConfig};
    use crate::shared::models::AppSettings;
    use std::sync::{Mutex, RwLock};

    fn test_state(data_dir: std::path::PathBuf) -> AppState {
        let cfg = PawchiveConfig::default();
        AppState {
            db: Arc::new(Db::open_in_memory().unwrap()),
            api: ApiClient::new(cfg.clone(), NetworkSettings::default()).unwrap(),
            cfg,
            settings: Arc::new(RwLock::new(AppSettings::default())),
            cancellations: Arc::new(Mutex::new(Default::default())),
            downloads: Arc::new(Mutex::new(Default::default())),
            download_gate: Arc::new(tokio::sync::Semaphore::new(1)),
            http: reqwest::Client::new(),
            mega: crate::infra::providers::mega::MegaResolver::new(reqwest::Client::new()),
            proton: Arc::new(crate::infra::providers::proton::ProtonResolver::new()),
            passwords: Arc::new(crate::infra::provider_passwords::ProviderPasswords::in_memory()),
            remote: Arc::new(crate::infra::providers::remote::RemoteResolver::new(
                reqwest::Client::new(),
            )),
            app_data_dir: data_dir.clone(),
            default_download_dir: data_dir,
            media_server: LocalMediaServer::test_instance(),
            post_media_cache: Arc::new(Default::default()),
            account: Arc::new(RwLock::new(None)),
        }
    }

    #[test]
    fn extracts_the_session_cookie_from_a_cookie_header() {
        assert_eq!(
            session_cookie("__ddg1=abc; session=flask.session.value; other=1").as_deref(),
            Some("flask.session.value")
        );
        assert_eq!(session_cookie("other=1"), None);
        assert_eq!(session_cookie("session="), None);
    }

    #[test]
    fn failed_logout_removal_keeps_the_account_active() {
        let directory = tempfile::tempdir().unwrap();
        let state = test_state(directory.path().to_path_buf());
        state.set_account(Some(AccountSession {
            username: "ada".into(),
            session: "secret".into(),
        }));
        // A directory at the session path deterministically makes remove_file
        // fail without changing permissions on the test's parent directory.
        std::fs::create_dir(account_file(&state)).unwrap();

        let result = AccountService::new(state.clone()).logout();

        assert!(result.is_err());
        assert!(state.account_state().logged_in);
    }
}
