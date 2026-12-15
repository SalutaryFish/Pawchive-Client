//! Private staging for resumable HTTP downloads. A destination may be moved,
//! reused or replaced after failure. Never resume from that public path.
use crate::shared::error::{AppError, AppResult};
use reqwest::{header, RequestBuilder, Response, StatusCode};
use std::path::{Path, PathBuf};
use tokio::fs;
use tokio::io::{AsyncSeekExt, SeekFrom};

#[derive(Debug)]
pub(super) struct Partial {
    path: PathBuf,
    etag: String,
    total: u64,
    pub offset: u64,
}

fn path(root: &Path, id: &str) -> Option<PathBuf> {
    let key = uuid::Uuid::parse_str(id).ok()?;
    Some(root.join("download-parts").join(format!("{key}.part")))
}

pub(super) async fn discard(root: &Path, id: &str) {
    if let Some(path) = path(root, id) {
        let _ = fs::remove_file(path.with_extension("json")).await;
        let _ = fs::remove_file(path).await;
    }
}

fn validator(headers: &header::HeaderMap) -> Option<&str> {
    let value = headers.get(header::ETAG)?.to_str().ok()?;
    (value.len() >= 2
        && value.len() <= 512
        && value.starts_with('"')
        && value.ends_with('"')
        && !value[1..value.len() - 1].contains('"'))
    .then_some(value)
}

pub(super) async fn load(root: &Path, id: &str) -> Option<Partial> {
    let path = path(root, id)?;
    let meta = fs::symlink_metadata(&path).await.ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    let bytes = fs::read(path.with_extension("json")).await.ok()?;
    let (etag, total): (String, u64) = serde_json::from_slice(&bytes).ok()?;
    if meta.len() >= total || total > i64::MAX as u64 {
        return None;
    }
    Some(Partial {
        path,
        etag,
        total,
        offset: meta.len(),
    })
}

pub(super) fn request(builder: RequestBuilder, partial: Option<&Partial>) -> RequestBuilder {
    let builder = builder.header(header::ACCEPT_ENCODING, "identity");
    match partial {
        Some(p) => builder
            .header(header::RANGE, format!("bytes={}-", p.offset))
            .header(header::IF_RANGE, &p.etag),
        None => builder.header(header::RANGE, "bytes=0-"),
    }
}

impl Partial {
    pub fn matches(&self, response: &Response) -> bool {
        response.status() == StatusCode::PARTIAL_CONTENT
            && validator(response.headers()) == Some(self.etag.as_str())
            && crate::infra::media::content_range(response.headers())
                == Some((self.offset, self.total - 1, self.total))
            && response
                .content_length()
                .is_none_or(|n| n == self.total - self.offset)
            && !response.headers().contains_key(header::CONTENT_ENCODING)
    }
}

fn io(e: std::io::Error) -> AppError {
    AppError::Io(format!("download staging: {e}"))
}

/// Open a verified prefix or start a new file. Only store an opaque strong
/// validator and size. Provider credentials and URLs never go in the sidecar.
pub(super) async fn open(
    root: &Path,
    id: &str,
    response: &Response,
    total: Option<i64>,
    prior: Option<Partial>,
) -> AppResult<Option<(fs::File, PathBuf)>> {
    if let Some(p) = prior {
        if !p.matches(response) {
            return Err(AppError::Network("The file changed while resuming".into()));
        }
        let mut file = fs::OpenOptions::new()
            .write(true)
            .open(&p.path)
            .await
            .map_err(io)?;
        if file.seek(SeekFrom::End(0)).await.map_err(io)? != p.offset {
            return Err(AppError::Io("Download prefix changed".into()));
        }
        return Ok(Some((file, p.path)));
    }
    discard(root, id).await;
    let (Some(path), Some(etag), Some(size)) = (
        path(root, id),
        validator(response.headers()),
        total.filter(|n| *n > 0),
    ) else {
        return Ok(None);
    };
    if response.headers().contains_key(header::CONTENT_ENCODING) {
        return Ok(None);
    }
    fs::create_dir_all(root.join("download-parts"))
        .await
        .map_err(io)?;
    let file = fs::File::create_new(&path).await.map_err(io)?;
    let metadata = serde_json::to_vec(&(etag, size)).map_err(|e| AppError::Io(e.to_string()))?;
    fs::write(path.with_extension("json"), metadata)
        .await
        .map_err(io)?;
    Ok(Some((file, path)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;
    use wiremock::{
        matchers::{header, method},
        Mock, MockServer, ResponseTemplate,
    };
    #[tokio::test]
    async fn resumes_only_an_identical_exact_suffix() {
        let dir = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let server = MockServer::start().await;
        let client = reqwest::Client::new();
        Mock::given(method("GET"))
            .and(header("Range", "bytes=0-"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("etag", "\"v1\"")
                    .set_body_string("abcdef"),
            )
            .mount(&server)
            .await;
        let first = request(client.get(server.uri()), None)
            .send()
            .await
            .unwrap();
        let (mut file, path) = open(dir.path(), &id, &first, Some(6), None)
            .await
            .unwrap()
            .unwrap();
        file.write_all(b"abc").await.unwrap();
        file.flush().await.unwrap();
        drop(file);
        let prefix = load(dir.path(), &id).await.unwrap();
        assert!(!prefix.matches(&first));
        for (tag, range, valid) in [
            ("\"v2\"", "bytes 3-5/6", false),
            ("W/\"v1\"", "bytes 3-5/6", false),
            ("\"v1\"", "bytes 2-4/6", false),
            ("\"v1\"", "bytes 3-5/6", true),
        ] {
            server.reset().await;
            Mock::given(method("GET"))
                .and(header("Range", "bytes=3-"))
                .and(header("If-Range", "\"v1\""))
                .respond_with(
                    ResponseTemplate::new(206)
                        .insert_header("content-range", range)
                        .insert_header("etag", tag)
                        .set_body_string("def"),
                )
                .mount(&server)
                .await;
            let response = request(client.get(server.uri()), Some(&prefix))
                .send()
                .await
                .unwrap();
            assert_eq!(prefix.matches(&response), valid);
            if valid {
                let (file, _) = open(
                    dir.path(),
                    &id,
                    &response,
                    Some(6),
                    load(dir.path(), &id).await,
                )
                .await
                .unwrap()
                .unwrap();
                let mut output = tokio::io::BufWriter::new(file);
                crate::infra::transfer::copy_suffix(
                    &mut { response },
                    &mut output,
                    None,
                    (3, None),
                    Some(6),
                    "file",
                    None,
                    None,
                )
                .await
                .unwrap();
                output.flush().await.unwrap();
                assert_eq!(fs::read(&path).await.unwrap(), b"abcdef");
            }
        }
        discard(dir.path(), &id).await;
        assert!(!path.exists());
    }
}
