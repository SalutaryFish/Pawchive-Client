//! Downloaded zip archives: list their contents and extract them into a
//! folder next to the archive so the files can be browsed and played.
//!
//! Archives come from creators, so every entry is treated as untrusted:
//! names that escape the folder, symlinks and encrypted entries are refused,
//! and the extracted size and entry count are capped against zip bombs.

use crate::shared::error::{AppError, AppResult};
use crate::shared::media_kind::{file_extension, media_kind_for};
use serde::Serialize;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};

/// Written into a finished extraction folder. It names the archive the folder
/// belongs to, so a folder the user made with the same name is never listed
/// or deleted as an extraction.
const MARKER: &str = ".pawchive-archive";
/// Device-local SQLite key for extracting zip downloads automatically.
pub(crate) const AUTO_EXTRACT_KEY: &str = "auto_extract_archives";
const MAX_ENTRIES: usize = 20_000;
const MAX_DEPTH: usize = 32;
const MAX_TOTAL_BYTES: u64 = 16 * 1024 * 1024 * 1024;
const MIN_ALLOWANCE: u64 = 512 * 1024 * 1024;
/// Highly compressible archives (text, raw art) may expand this many times.
const MAX_RATIO: u64 = 20;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveEntry {
    /// Path inside the archive, with `/` separators.
    pub relative_path: String,
    pub name: String,
    pub size: u64,
    pub media_kind: String,
    /// Extracted file on disk, once the archive has been extracted.
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveListing {
    pub extracted: bool,
    pub folder: Option<String>,
    pub entries: Vec<ArchiveEntry>,
    pub total_bytes: u64,
    /// Entries left out because they were unsafe, links or system files.
    pub skipped: u32,
}

pub(crate) fn is_supported_archive(name: &str) -> bool {
    matches!(file_extension(name).as_str(), "zip" | "cbz")
}

fn archive_stem(archive: &Path) -> String {
    let stem = archive
        .file_stem()
        .map(|stem| stem.to_string_lossy().trim().to_string())
        .unwrap_or_default();
    if stem.is_empty() || stem.starts_with('.') {
        "archive".to_string()
    } else {
        stem
    }
}

fn archive_name(archive: &Path) -> String {
    archive
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn candidate_dirs(archive: &Path) -> impl Iterator<Item = PathBuf> + '_ {
    let parent = archive.parent().unwrap_or_else(|| Path::new("."));
    let stem = archive_stem(archive);
    (0..100).map(move |index| match index {
        0 => parent.join(&stem),
        1 => parent.join(format!("{stem} (zip)")),
        n => parent.join(format!("{stem} (zip {n})")),
    })
}

fn owns(dir: &Path, archive: &Path) -> bool {
    fs::read_to_string(dir.join(MARKER))
        .map(|content| content.trim() == archive_name(archive))
        .unwrap_or(false)
}

/// The folder an earlier extraction of `archive` produced, if any.
pub(crate) fn extracted_dir(archive: &Path) -> Option<PathBuf> {
    candidate_dirs(archive)
        .take_while(|dir| dir.exists())
        .find(|dir| dir.is_dir() && owns(dir, archive))
}

fn target_dir(archive: &Path) -> AppResult<PathBuf> {
    candidate_dirs(archive)
        .find(|dir| !dir.exists() || (dir.is_dir() && owns(dir, archive)))
        .ok_or_else(|| AppError::Io("could not choose a folder for the archive".into()))
}

fn size_allowance(archive_len: u64) -> u64 {
    archive_len
        .saturating_mul(MAX_RATIO)
        .clamp(MIN_ALLOWANCE, MAX_TOTAL_BYTES)
}

/// Junk that archive tools add and nobody wants to browse.
fn is_system_file(relative: &Path) -> bool {
    relative.components().any(|component| match component {
        Component::Normal(name) => {
            let name = name.to_string_lossy();
            name == "__MACOSX" || name == ".DS_Store" || name == "Thumbs.db" || name == MARKER
        }
        _ => false,
    })
}

fn slash_path(relative: &Path) -> String {
    relative
        .components()
        .filter_map(|component| match component {
            Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn entry(relative: &Path, size: u64, path: Option<&Path>) -> ArchiveEntry {
    let name = relative
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    ArchiveEntry {
        relative_path: slash_path(relative),
        media_kind: media_kind_for(&name).as_str().to_string(),
        name,
        size,
        path: path.map(|path| path.to_string_lossy().into_owned()),
    }
}

fn zip_error(error: zip::result::ZipError) -> AppError {
    match error {
        zip::result::ZipError::Io(error) => {
            AppError::Io(format!("could not read the zip file: {error}"))
        }
        zip::result::ZipError::UnsupportedArchive(reason) => {
            AppError::Validation(format!("this zip file is not supported: {reason}"))
        }
        zip::result::ZipError::CompressionMethodNotSupported(_) => AppError::Validation(
            "this zip file uses a compression method Pawchive cannot open".into(),
        ),
        other => AppError::Validation(format!("this zip file could not be read: {other}")),
    }
}

fn open(archive: &Path) -> AppResult<zip::ZipArchive<File>> {
    let file = File::open(archive)
        .map_err(|error| AppError::Io(format!("could not open the zip file: {error}")))?;
    zip::ZipArchive::new(file).map_err(zip_error)
}

/// List an archive without extracting it, from its central directory.
fn list_zip(archive: &Path) -> AppResult<ArchiveListing> {
    let mut zip = open(archive)?;
    let mut entries = Vec::new();
    let mut skipped = 0u32;
    let mut total = 0u64;
    for index in 0..zip.len().min(MAX_ENTRIES) {
        let file = zip.by_index_raw(index).map_err(zip_error)?;
        if file.is_dir() {
            continue;
        }
        let Some(relative) = file.enclosed_name() else {
            skipped += 1;
            continue;
        };
        if file.is_symlink() || is_system_file(&relative) {
            skipped += 1;
            continue;
        }
        total = total.saturating_add(file.size());
        entries.push(entry(&relative, file.size(), None));
    }
    Ok(ArchiveListing {
        extracted: false,
        folder: None,
        entries,
        total_bytes: total,
        skipped,
    })
}

fn walk(dir: &Path, base: &Path, depth: usize, out: &mut Vec<ArchiveEntry>) -> AppResult<()> {
    if depth > MAX_DEPTH {
        return Ok(());
    }
    let read = fs::read_dir(dir)
        .map_err(|error| AppError::Io(format!("could not read the extracted folder: {error}")))?;
    for item in read.flatten() {
        if out.len() >= MAX_ENTRIES {
            break;
        }
        let path = item.path();
        // Never follow links, even ones created outside Pawchive.
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let Ok(relative) = path.strip_prefix(base) else {
            continue;
        };
        if is_system_file(relative) {
            continue;
        }
        if meta.is_dir() {
            walk(&path, base, depth + 1, out)?;
        } else if meta.is_file() {
            out.push(entry(relative, meta.len(), Some(&path)));
        }
    }
    Ok(())
}

fn list_extracted(dir: &Path) -> AppResult<ArchiveListing> {
    let mut entries = Vec::new();
    walk(dir, dir, 0, &mut entries)?;
    let total = entries.iter().map(|entry| entry.size).sum();
    Ok(ArchiveListing {
        extracted: true,
        folder: Some(dir.to_string_lossy().into_owned()),
        entries,
        total_bytes: total,
        skipped: 0,
    })
}

/// List an archive: the extracted files when it has been extracted,
/// otherwise the entries recorded in the zip.
pub(crate) fn list(archive: &Path) -> AppResult<ArchiveListing> {
    match extracted_dir(archive) {
        Some(dir) => list_extracted(&dir),
        None => list_zip(archive),
    }
}

fn too_large() -> AppError {
    AppError::Validation("this zip file expands to more data than Pawchive will extract".into())
}

fn extract_into(archive: &Path, staging: &Path, allowance: u64) -> AppResult<u32> {
    let mut remaining = allowance;
    let mut zip = open(archive)?;
    if zip.len() > MAX_ENTRIES {
        return Err(AppError::Validation(
            "this zip file has too many entries to extract".into(),
        ));
    }
    let mut skipped = 0u32;
    for index in 0..zip.len() {
        let mut file = zip.by_index(index).map_err(|error| match error {
            zip::result::ZipError::UnsupportedArchive(reason)
                if reason.to_ascii_lowercase().contains("password") =>
            {
                AppError::Validation("password-protected zip files are not supported yet".into())
            }
            other => zip_error(other),
        })?;
        if file.encrypted() {
            return Err(AppError::Validation(
                "password-protected zip files are not supported yet".into(),
            ));
        }
        let Some(relative) = file.enclosed_name() else {
            skipped += 1;
            continue;
        };
        if file.is_symlink() || is_system_file(&relative) {
            skipped += 1;
            continue;
        }
        let target = staging.join(&relative);
        if !target.starts_with(staging) {
            skipped += 1;
            continue;
        }
        if file.is_dir() {
            fs::create_dir_all(&target)
                .map_err(|error| AppError::Io(format!("could not create a folder: {error}")))?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| AppError::Io(format!("could not create a folder: {error}")))?;
        }
        // Header sizes can lie; count what is actually written.
        let mut out = File::create(&target)
            .map_err(|error| AppError::Io(format!("could not write an extracted file: {error}")))?;
        let written = io::copy(&mut (&mut file).take(remaining.saturating_add(1)), &mut out)
            .map_err(|error| AppError::Io(format!("could not extract a file: {error}")))?;
        if written > remaining {
            return Err(too_large());
        }
        remaining -= written;
        out.flush()
            .map_err(|error| AppError::Io(format!("could not write an extracted file: {error}")))?;
    }
    Ok(skipped)
}

/// Extract `archive` into a folder next to it and list the result.
///
/// Files go into a hidden staging folder first; the folder is only renamed
/// into place, with its marker, once every entry was written. A failure or
/// a concurrent extraction leaves no half-filled folder behind.
pub(crate) fn extract(archive: &Path) -> AppResult<ArchiveListing> {
    if let Some(dir) = extracted_dir(archive) {
        return list_extracted(&dir);
    }
    let parent = archive
        .parent()
        .ok_or_else(|| AppError::Io("the zip file has no folder".into()))?;
    let staging = parent.join(format!(
        ".{}.extracting-{}",
        archive_stem(archive),
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&staging)
        .map_err(|error| AppError::Io(format!("could not create a folder: {error}")))?;
    let result = (|| {
        let archive_len = fs::metadata(archive)
            .map(|meta| meta.len())
            .map_err(|error| AppError::Io(format!("could not read the zip file: {error}")))?;
        let skipped = extract_into(archive, &staging, size_allowance(archive_len))?;
        fs::write(staging.join(MARKER), archive_name(archive))
            .map_err(|error| AppError::Io(format!("could not finish extracting: {error}")))?;
        let target = target_dir(archive)?;
        if target.exists() {
            // Another extraction of the same archive finished first.
            let _ = fs::remove_dir_all(&staging);
        } else if let Err(error) = fs::rename(&staging, &target) {
            if !owns(&target, archive) {
                return Err(AppError::Io(format!(
                    "could not finish extracting: {error}"
                )));
            }
            let _ = fs::remove_dir_all(&staging);
        }
        let mut listing = list_extracted(&target)?;
        listing.skipped = skipped;
        Ok(listing)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

/// Extract a finished zip download in the background when the user turned
/// on automatic extraction. Failures leave the zip as it is; the user can
/// still extract it by hand and see the reason.
pub(crate) fn spawn_auto_extract(db: std::sync::Arc<crate::infra::sqlite::Db>, archive: PathBuf) {
    tokio::spawn(async move {
        let _ = crate::shared::task::blocking(move || {
            if db.get_raw_setting(AUTO_EXTRACT_KEY)?.as_deref() != Some("1") {
                return Ok(());
            }
            if let Err(error) = extract(&archive) {
                tracing::warn!("automatic zip extraction failed: {error}");
            }
            Ok(())
        })
        .await;
    });
}

/// Remove the folder extracted from `archive`, if Pawchive made one inside
/// `root`.
pub(crate) fn remove_extracted(root: &Path, archive: &Path) {
    let Some(dir) = extracted_dir(archive) else {
        return;
    };
    let (Ok(root), Ok(dir)) = (root.canonicalize(), dir.canonicalize()) else {
        return;
    };
    if dir.starts_with(&root) && dir != root {
        let _ = fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;

    fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let file = File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (name, data) in entries {
            if name.ends_with('/') {
                zip.add_directory(*name, options).unwrap();
            } else {
                zip.start_file(*name, options).unwrap();
                zip.write_all(data).unwrap();
            }
        }
        zip.finish().unwrap();
    }

    #[test]
    fn lists_then_extracts_next_to_the_archive() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("Pack 1.zip");
        write_zip(
            &archive,
            &[
                ("pages/", b""),
                ("pages/02.png", b"two"),
                ("pages/01.png", b"one"),
                ("clip.mp4", b"video"),
                ("__MACOSX/._01.png", b"junk"),
                ("notes.txt", b"hi"),
            ],
        );

        let listing = list(&archive).unwrap();
        assert!(!listing.extracted);
        assert_eq!(listing.skipped, 1);
        let mut paths: Vec<_> = listing
            .entries
            .iter()
            .map(|entry| (entry.relative_path.as_str(), entry.media_kind.as_str()))
            .collect();
        paths.sort();
        assert_eq!(
            paths,
            vec![
                ("clip.mp4", "video"),
                ("notes.txt", "document"),
                ("pages/01.png", "image"),
                ("pages/02.png", "image"),
            ]
        );

        let extracted = extract(&archive).unwrap();
        assert!(extracted.extracted);
        let folder = dir.path().join("Pack 1");
        assert_eq!(extracted.folder.as_deref(), folder.to_str());
        assert_eq!(fs::read(folder.join("pages/01.png")).unwrap(), b"one");
        assert!(!folder.join("__MACOSX").exists());
        assert_eq!(extracted.entries.len(), 4);
        assert!(extracted.entries.iter().all(|entry| entry
            .path
            .as_deref()
            .is_some_and(|path| Path::new(path).is_file())));

        // A second extraction reuses the folder and listing reads from disk.
        let again = extract(&archive).unwrap();
        assert_eq!(again.folder, extracted.folder);
        assert!(list(&archive).unwrap().extracted);
        // No staging folders are left behind.
        let leftovers = fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|item| item.file_name().to_string_lossy().contains(".extracting-"))
            .count();
        assert_eq!(leftovers, 0);
    }

    #[test]
    fn never_writes_outside_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("evil.zip");
        write_zip(&archive, &[("../escape.txt", b"bad"), ("ok.png", b"fine")]);
        let listing = extract(&archive).unwrap();
        assert!(!dir.path().parent().unwrap().join("escape.txt").exists());
        assert!(!dir.path().join("escape.txt").exists());
        let names: Vec<_> = listing
            .entries
            .iter()
            .map(|e| e.relative_path.clone())
            .collect();
        assert!(names.contains(&"ok.png".to_string()));
        assert!(names.iter().all(|name| !name.contains("..")));
    }

    #[test]
    fn keeps_a_folder_the_user_made_and_removes_only_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("set.zip");
        write_zip(&archive, &[("a.png", b"a")]);
        let mine = dir.path().join("set");
        fs::create_dir(&mine).unwrap();
        fs::write(mine.join("keep.txt"), b"user").unwrap();

        let listing = extract(&archive).unwrap();
        let folder = PathBuf::from(listing.folder.unwrap());
        assert_eq!(folder, dir.path().join("set (zip)"));
        assert_eq!(extracted_dir(&archive), Some(folder.clone()));

        remove_extracted(dir.path(), &archive);
        assert!(!folder.exists());
        assert!(mine.join("keep.txt").is_file());
        // Without an extraction, nothing is removed.
        remove_extracted(dir.path(), &archive);
        assert!(mine.is_dir());
    }

    #[test]
    fn stops_an_archive_that_expands_too_far() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("bomb.zip");
        let big = vec![0u8; 4096];
        write_zip(&archive, &[("a.bin", &big[..]), ("b.bin", &big[..])]);
        let staging = dir.path().join("staging");
        fs::create_dir(&staging).unwrap();
        assert!(matches!(
            extract_into(&archive, &staging, 6000),
            Err(AppError::Validation(_))
        ));
        let fits = dir.path().join("fits");
        fs::create_dir(&fits).unwrap();
        assert_eq!(extract_into(&archive, &fits, 8192).unwrap(), 0);
        assert_eq!(size_allowance(10), MIN_ALLOWANCE);
        assert_eq!(size_allowance(u64::MAX / 2), MAX_TOTAL_BYTES);
    }

    #[test]
    fn reports_a_corrupt_file_as_invalid() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("broken.zip");
        fs::write(&archive, b"not a zip").unwrap();
        assert!(matches!(list(&archive), Err(AppError::Validation(_))));
        assert!(matches!(extract(&archive), Err(AppError::Validation(_))));
        assert!(extracted_dir(&archive).is_none());
    }

    #[test]
    fn recognizes_zip_and_comic_archives() {
        assert!(is_supported_archive("Pack.ZIP"));
        assert!(is_supported_archive("issue.cbz"));
        assert!(!is_supported_archive("pack.rar"));
    }
}
