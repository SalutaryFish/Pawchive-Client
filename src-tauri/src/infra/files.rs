use crate::shared::error::AppResult;
use std::path::Path;

/// Replace a file using a sibling temporary file. A failed rename must
/// never unlink the last good copy, even when the target already exists.
pub(crate) fn publish(temp: &Path, path: &Path) -> AppResult<()> {
    if let Err(error) = std::fs::rename(temp, path) {
        let _ = std::fs::remove_file(temp);
        return Err(error.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn failed_publish_preserves_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("existing.json");
        std::fs::write(&target, b"original").unwrap();
        let missing = dir.path().join("missing.tmp");
        assert!(super::publish(&missing, &target).is_err());
        assert_eq!(std::fs::read(target).unwrap(), b"original");
    }
}
