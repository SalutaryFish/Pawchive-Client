//! Opt-in desktop timer for the current login session. The waiting process
//! opens no webview, network client or database. A normal launch invalidates it.
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::now_ts;
use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};

static NEXT: AtomicI64 = AtomicI64::new(0);
const HORIZON: i64 = 8 * 86400;

pub(crate) fn arm(at: Option<i64>) -> AppResult<()> {
    let time = at.unwrap_or_default();
    if time < 0 || time > now_ts() + HORIZON {
        return Err(AppError::Validation("Invalid download wake time".into()));
    }
    NEXT.store(time, Ordering::Release);
    Ok(())
}

const ARG: &str = "--pawchive-download-timer";
const NAME: &str = "download-wake.token";

pub(crate) fn disarm_previous(root: &Path) {
    let _ = std::fs::remove_file(root.join(NAME));
}

pub(crate) fn on_exit(root: &Path) -> AppResult<()> {
    use std::process::{Command, Stdio};
    let time = NEXT.swap(0, Ordering::AcqRel);
    if time <= 0 {
        return Ok(());
    }
    let nonce = uuid::Uuid::new_v4().to_string();
    let marker = root.join(NAME);
    std::fs::write(&marker, &nonce)?;
    let child = Command::new(std::env::current_exe()?)
        .arg(ARG)
        .arg(&marker)
        .arg(nonce)
        .arg(time.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    if let Err(error) = child {
        disarm_previous(root);
        return Err(error.into());
    }
    Ok(())
}

fn still_armed(marker: &Path, nonce: &str) -> bool {
    marker.file_name().is_some_and(|name| name == NAME)
        && std::fs::symlink_metadata(marker).is_ok_and(|m| m.is_file() && m.len() == 36)
        && std::fs::read_to_string(marker).is_ok_and(|v| v == nonce)
}

pub(crate) fn should_start() -> bool {
    let mut args = std::env::args_os().skip(1);
    if args.next().is_none_or(|arg| arg != ARG) {
        return true;
    }
    let (Some(marker), Some(nonce), Some(time)) = (args.next(), args.next(), args.next()) else {
        return false;
    };
    let Some(nonce) = nonce.to_str() else {
        return false;
    };
    let Some(time) = time.to_str().and_then(|v| v.parse::<i64>().ok()) else {
        return false;
    };
    if uuid::Uuid::parse_str(nonce).is_err() || time <= 0 || time > now_ts() + HORIZON {
        return false;
    }
    let marker = Path::new(&marker);
    // Let the previous WebView finish closing before checking an overdue timer.
    std::thread::sleep(std::time::Duration::from_secs(2));
    while still_armed(marker, nonce) {
        let remaining = time - now_ts();
        if remaining <= 0 {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_secs(remaining.min(30) as u64));
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn relaunch_supersedes_the_previous_timer() {
        let root = tempfile::tempdir().unwrap();
        let marker = root.path().join(NAME);
        let nonce = uuid::Uuid::new_v4().to_string();
        std::fs::write(&marker, &nonce).unwrap();
        assert!(still_armed(&marker, &nonce));
        assert!(!still_armed(&marker, &uuid::Uuid::new_v4().to_string()));
        disarm_previous(root.path());
        assert!(!still_armed(&marker, &nonce));
        assert!(arm(Some(now_ts() + HORIZON + 100)).is_err());
    }
}
