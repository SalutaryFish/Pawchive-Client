use crate::shared::error::{AppError, AppResult};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Passwords for MEGA, Proton Drive and Nextcloud public links.
///
/// Session-only passwords stay in memory. Remembered passwords are written to
/// a small app-data JSON file with owner-only permissions on Unix. A wrong
/// password is removed by the provider resolver before the UI asks again.
pub struct ProviderPasswords {
    path: Option<PathBuf>,
    remembered: Mutex<HashMap<String, String>>,
    session: Mutex<HashMap<String, String>>,
}

impl ProviderPasswords {
    pub fn load(path: PathBuf) -> Self {
        let remembered = match std::fs::read_to_string(&path) {
            Ok(raw) => match serde_json::from_str::<HashMap<String, String>>(&raw) {
                Ok(entries) => entries,
                Err(error) => {
                    tracing::warn!(%error, "ignoring unreadable provider password store");
                    HashMap::new()
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
            Err(error) => {
                tracing::warn!(%error, "could not read provider password store");
                HashMap::new()
            }
        };
        Self {
            path: Some(path),
            remembered: Mutex::new(remembered),
            session: Mutex::new(HashMap::new()),
        }
    }

    pub fn in_memory() -> Self {
        Self {
            path: None,
            remembered: Mutex::new(HashMap::new()),
            session: Mutex::new(HashMap::new()),
        }
    }

    pub fn get(&self, key: &str) -> Option<String> {
        if let Ok(session) = self.session.lock() {
            if let Some(password) = session.get(key) {
                return Some(password.clone());
            }
        }
        self.remembered
            .lock()
            .ok()
            .and_then(|remembered| remembered.get(key).cloned())
    }

    pub fn set(&self, key: &str, password: &str, remember: bool) -> AppResult<()> {
        if password.is_empty() {
            return Err(AppError::Validation(
                "the link password cannot be empty".into(),
            ));
        }
        if password.len() > 2_048 {
            return Err(AppError::Validation("the link password is too long".into()));
        }
        self.update(key, Some(password), remember)
    }

    pub fn forget(&self, key: &str) -> AppResult<()> {
        self.update(key, None, false)
    }

    /// Resolver invalidation is best effort. Explicit user requests use
    /// forget so persistence failures reach the caller.
    pub fn remove(&self, key: &str) {
        if let Err(error) = self.forget(key) {
            tracing::warn!(%error, "could not update provider password store");
        }
    }

    fn update(&self, key: &str, password: Option<&str>, remember: bool) -> AppResult<()> {
        let poisoned = |_| AppError::Internal("provider password store is poisoned".into());
        let mut session = self.session.lock().map_err(poisoned)?;
        let mut remembered = self.remembered.lock().map_err(poisoned)?;
        let saved = password.filter(|_| remember);
        if remembered.get(key).map(String::as_str) != saved {
            let mut next = remembered.clone();
            if let Some(value) = saved {
                next.insert(key.to_owned(), value.to_owned());
            } else {
                next.remove(key);
            }
            self.persist(&next)?;
            *remembered = next;
        }
        if let Some(value) = password {
            session.insert(key.to_owned(), value.to_owned());
        } else {
            session.remove(key);
        }
        Ok(())
    }

    fn persist(&self, entries: &HashMap<String, String>) -> AppResult<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let parent = path.parent().unwrap_or_else(|| Path::new("."));
        std::fs::create_dir_all(parent)?;
        let temp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
        let bytes = serde_json::to_vec_pretty(entries)?;
        // Create the temp file with restrictive permissions from the start.
        // Writing first and chmodding after would leave a window where every
        // remembered provider password is world-readable.
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)?;
            file.write_all(&bytes)?;
        }
        #[cfg(not(unix))]
        std::fs::write(&temp, bytes)?;
        super::files::publish(&temp, path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_and_forgets_passwords() {
        let store = ProviderPasswords::in_memory();
        store.set("mega:abc", "first", false).unwrap();
        assert_eq!(store.get("mega:abc").as_deref(), Some("first"));
        store.set("mega:abc", "second", true).unwrap();
        assert_eq!(store.get("mega:abc").as_deref(), Some("second"));
        store.remove("mega:abc");
        assert_eq!(store.get("mega:abc"), None);
    }

    #[test]
    fn retries_persistence_after_a_failed_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("passwords.json");
        let store = ProviderPasswords::load(path.clone());
        std::fs::create_dir(&path).unwrap();
        assert!(store.set("example", "test", true).is_err());
        assert!(store.set("example", "test", true).is_err());
        assert_eq!(store.get("example"), None);
        std::fs::remove_dir(&path).unwrap();
        store.set("example", "test", true).unwrap();
        assert_eq!(
            ProviderPasswords::load(path).get("example").as_deref(),
            Some("test")
        );
    }

    #[test]
    fn failed_forget_can_be_retried() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("passwords.json");
        let store = ProviderPasswords::load(path.clone());
        store.set("example", "test", true).unwrap();
        let saved = dir.path().join("saved.json");
        std::fs::rename(&path, &saved).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(store.forget("example").is_err());
        assert_eq!(store.get("example").as_deref(), Some("test"));
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(saved, &path).unwrap();
        store.forget("example").unwrap();
        assert_eq!(ProviderPasswords::load(path).get("example"), None);
    }

    #[test]
    fn rejects_empty_passwords() {
        let store = ProviderPasswords::in_memory();
        assert!(store.set("proton:abc", "", true).is_err());
    }

    #[test]
    fn persists_only_remembered_passwords() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("provider-passwords.json");
        let store = ProviderPasswords::load(path.clone());
        store.set("proton:a", "remember me", true).unwrap();
        store.set("proton:b", "this session only", false).unwrap();

        let reloaded = ProviderPasswords::load(path);
        assert_eq!(reloaded.get("proton:a").as_deref(), Some("remember me"));
        assert_eq!(reloaded.get("proton:b"), None);
    }
}
