use super::crypto::{
    decode_base64_url, decrypt_attributes, decrypt_key_blocks, derive_keys, folder_key_from_bytes,
};
use super::links::{
    parse_file_link, parse_folder_file_link, MegaFile, MegaFolderFile, MegaFolderFileLink,
    MegaFolderLink, MegaLink,
};
use super::password::{decrypt_protected_link, is_protected_link, password_key, PasswordLinkError};
use crate::infra::provider_passwords::ProviderPasswords;
use crate::shared::error::{AppError, AppResult};
use crate::shared::security::{safe_filename, validate_media_remote_url};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const API_URL: &str = "https://g.api.mega.co.nz/cs";
const CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const DECRYPTED_TTL: Duration = Duration::from_secs(10 * 60);
const API_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_FOLDER_NODES: usize = 10_000;
const MAX_FOLDER_FILES: usize = 2_000;
static NEXT_SEQUENCE: AtomicI64 = AtomicI64::new(1);

fn mega_api_error(code: i64) -> AppError {
    match code {
        -9 => AppError::NotFound,
        // A busy server is transient, so it must not mark an attachment as
        // permanently unavailable in the post UI.
        -3 => AppError::Network("MEGA is busy; try again shortly".into()),
        -11 | -16 | -18 => AppError::Unavailable(format!("MEGA rejected this file (error {code})")),
        _ => AppError::Unavailable(format!("MEGA could not provide this file (error {code})")),
    }
}

fn parse_file_item(item: Value, link_key: &[u8], fallback: &str) -> AppResult<MegaFile> {
    let (key, nonce) = derive_keys(link_key)
        .ok_or_else(|| AppError::Validation("MEGA link key is invalid".into()))?;
    let size = item
        .get("s")
        .and_then(Value::as_u64)
        .ok_or_else(|| AppError::InvalidResponse("MEGA response has no file size".into()))?;
    let attributes = item
        .get("at")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::InvalidResponse("MEGA response has no attributes".into()))?;
    let download = item
        .get("g")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Unavailable("MEGA did not return a download link".into()))?;
    // The CDN currently advertises plain HTTP even though the same host
    // accepts HTTPS. The client is HTTPS-only, so upgrade the scheme.
    let download = match download.strip_prefix("http://") {
        Some(rest) => format!("https://{rest}"),
        None => download.to_string(),
    };
    let download_url = validate_media_remote_url(&download)
        .map_err(|_| AppError::UnsafeUrl("MEGA returned an unsafe download URL".into()))?
        .to_string();
    let encrypted = decode_base64_url(attributes)
        .ok_or_else(|| AppError::InvalidResponse("MEGA attributes are not valid base64".into()))?;
    let attributes = decrypt_attributes(&encrypted, &key)
        .ok_or_else(|| AppError::Unavailable("could not decrypt MEGA file metadata".into()))?;
    let name = attributes
        .get("n")
        .and_then(Value::as_str)
        .map(safe_filename)
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| format!("mega-{fallback}"));
    Ok(MegaFile {
        name,
        size,
        download_url,
        key,
        nonce,
    })
}

pub(super) async fn fetch_file(client: &reqwest::Client, link: &MegaLink) -> AppResult<MegaFile> {
    let link_key = decode_base64_url(&link.key)
        .ok_or_else(|| AppError::Validation("MEGA link key is invalid".into()))?;

    let mut last_error = AppError::Unavailable("MEGA did not return a download link".into());
    for attempt in 0..3 {
        let sequence = NEXT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let request = client
            .post(API_URL)
            .query(&[("id", sequence.to_string())])
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .timeout(API_TIMEOUT)
            .body(json!([{ "a": "g", "g": 1, "p": link.handle }]).to_string());
        let response = request.send().await.map_err(|error| {
            AppError::Network(crate::shared::security::network_error_message(&error))
        })?;
        if !response.status().is_success() {
            return Err(AppError::Unavailable(format!(
                "MEGA metadata request answered HTTP {}",
                response.status().as_u16()
            )));
        }
        let value: Value = response.json().await.map_err(|error| {
            AppError::InvalidResponse(format!("invalid MEGA response: {error}"))
        })?;
        let item = match value {
            Value::Array(mut items) => items.drain(..).next().unwrap_or(Value::Null),
            other => other,
        };
        if let Some(code) = item.as_i64() {
            let error = mega_api_error(code);
            if code == -3 && attempt < 2 {
                last_error = error;
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
            return Err(error);
        }
        return parse_file_item(item, &link_key, &link.handle);
    }
    Err(last_error)
}

/// Download metadata for a file that lives inside a shared folder. MEGA
/// requires the original folder link handle as `n` in the query string and the
/// file handle as `n` in the request body.
async fn fetch_folder_file(
    client: &reqwest::Client,
    folder_handle: &str,
    file_handle: &str,
    link_key: &[u8],
) -> AppResult<MegaFile> {
    let mut last_error = AppError::Unavailable("MEGA did not return a download link".into());
    for attempt in 0..3 {
        let sequence = NEXT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let request = client
            .post(API_URL)
            .query(&[
                ("id", sequence.to_string()),
                ("n", folder_handle.to_string()),
            ])
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .timeout(API_TIMEOUT)
            .body(json!([{ "a": "g", "g": 1, "ssl": 0, "n": file_handle }]).to_string());
        let response = request.send().await.map_err(|error| {
            AppError::Network(crate::shared::security::network_error_message(&error))
        })?;
        if !response.status().is_success() {
            return Err(AppError::Unavailable(format!(
                "MEGA folder file request answered HTTP {}",
                response.status().as_u16()
            )));
        }
        let value: Value = response.json().await.map_err(|error| {
            AppError::InvalidResponse(format!("invalid MEGA folder response: {error}"))
        })?;
        let item = match value {
            Value::Array(mut items) => items.drain(..).next().unwrap_or(Value::Null),
            other => other,
        };
        if let Some(code) = item.as_i64() {
            let error = mega_api_error(code);
            if code == -3 && attempt < 2 {
                last_error = error;
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
            return Err(error);
        }
        return parse_file_item(item, link_key, file_handle);
    }
    Err(last_error)
}

/// Read the decrypted `n` attribute for a node key. Attribute metadata is the
/// only reliable way to confirm that a compound node key was decrypted with
/// the right share key.
fn attribute_name(attributes: Option<&str>, key: &[u8; 16]) -> Option<String> {
    let attributes = decode_base64_url(attributes?)?;
    let attributes = decrypt_attributes(&attributes, key)?;
    attributes
        .get("n")
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Decrypt a MEGA node key from the `k` attribute. Folder-link listings use
/// both `handle:key` and compound `handle:key/handle:key` values, where each
/// entry is the node key encrypted with a different share key. Try every entry
/// whose handle already has a folder key. The decrypted attributes must match
/// before the key is accepted, so a wrong share key cannot list a file with an
/// unusable key.
fn decrypt_node_key(
    key_field: &str,
    node_type: i64,
    attributes: Option<&str>,
    folder_keys: &HashMap<String, [u8; 16]>,
) -> Option<(Vec<u8>, String)> {
    for entry in key_field.split('/') {
        let Some((handle, encoded)) = entry.split_once(':') else {
            continue;
        };
        let Some(parent_key) = folder_keys.get(handle) else {
            continue;
        };
        let Some(encrypted) = decode_base64_url(encoded) else {
            continue;
        };
        let Some(key_bytes) = decrypt_key_blocks(&encrypted, parent_key) else {
            continue;
        };
        let key = if node_type == 1 {
            if key_bytes.len() != 16 {
                continue;
            }
            let Some(folder_key) = folder_key_from_bytes(&key_bytes) else {
                continue;
            };
            folder_key
        } else {
            if key_bytes.len() != 32 {
                continue;
            }
            let Some((key, _)) = derive_keys(&key_bytes) else {
                continue;
            };
            key
        };
        let Some(name) = attribute_name(attributes, &key) else {
            continue;
        };
        return Some((key_bytes, name));
    }
    None
}

#[derive(Clone)]
struct CachedFile {
    file: MegaFile,
    fetched_at: Instant,
}

#[derive(Clone)]
struct CachedFolder {
    files: Vec<MegaFolderFile>,
    fetched_at: Instant,
}

/// Resolves MEGA links and keeps recent results so opening a post, reading its
/// metadata and starting playback only hit the MEGA API once.
#[derive(Clone)]
pub struct MegaResolver {
    client: reqwest::Client,
    folder_api_url: String,
    inflight: Arc<super::super::inflight::Inflight<MegaFile>>,
    cache: Arc<Mutex<HashMap<String, CachedFile>>>,
    folders: Arc<Mutex<HashMap<String, CachedFolder>>>,
    passwords: Arc<ProviderPasswords>,
    decrypted: Arc<Mutex<HashMap<String, (String, Instant)>>>,
}

impl MegaResolver {
    #[cfg(test)]
    pub fn new(client: reqwest::Client) -> Self {
        Self::with_passwords(client, Arc::new(ProviderPasswords::in_memory()))
    }

    #[cfg(test)]
    pub fn with_folder_api_url(client: reqwest::Client, api_url: &str) -> Self {
        let mut resolver = Self::with_passwords(client, Arc::new(ProviderPasswords::in_memory()));
        resolver.folder_api_url = api_url.to_string();
        resolver
    }

    pub fn with_passwords(client: reqwest::Client, passwords: Arc<ProviderPasswords>) -> Self {
        Self {
            client,
            folder_api_url: API_URL.to_string(),
            inflight: Arc::default(),
            cache: Arc::new(Mutex::new(HashMap::new())),
            folders: Arc::new(Mutex::new(HashMap::new())),
            passwords,
            decrypted: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }

    pub fn client_clone(&self) -> reqwest::Client {
        self.client.clone()
    }

    fn cache_key(link: &MegaLink) -> String {
        format!("{}!{}", link.handle, link.key)
    }

    fn cached(&self, key: &str) -> Option<MegaFile> {
        let cache = self.cache.lock().ok()?;
        let entry = cache.get(key)?;
        if entry.fetched_at.elapsed() < CACHE_TTL {
            Some(entry.file.clone())
        } else {
            None
        }
    }

    fn store(&self, key: String, file: MegaFile) {
        if let Ok(mut cache) = self.cache.lock() {
            // Keep the cache bounded when a long session opens many links.
            if cache.len() >= 128 {
                cache.clear();
            }
            cache.insert(
                key,
                CachedFile {
                    file,
                    fetched_at: Instant::now(),
                },
            );
        }
    }

    fn folder_cache_key(link: &MegaFolderLink) -> String {
        format!("{}!{}", link.handle, link.key)
    }

    fn cached_folder(&self, key: &str) -> Option<Vec<MegaFolderFile>> {
        let cache = self.folders.lock().ok()?;
        let entry = cache.get(key)?;
        if entry.fetched_at.elapsed() < CACHE_TTL {
            Some(entry.files.clone())
        } else {
            None
        }
    }

    fn store_folder(&self, key: String, files: Vec<MegaFolderFile>) {
        if let Ok(mut cache) = self.folders.lock() {
            if cache.len() >= 32 {
                cache.clear();
            }
            cache.insert(
                key,
                CachedFolder {
                    files,
                    fetched_at: Instant::now(),
                },
            );
        }
    }

    /// Decrypt a `#P!` link into the standard link, or return `None` when the
    /// URL is not password protected.
    pub async fn decrypt_link(&self, raw: &str) -> AppResult<Option<String>> {
        if !is_protected_link(raw) {
            return Ok(None);
        }
        let key = password_key(raw)
            .ok_or_else(|| AppError::Validation("invalid MEGA password-protected link".into()))?;
        let password = self
            .passwords
            .get(&key)
            .ok_or_else(|| AppError::PasswordRequired {
                provider: "MEGA",
                url: raw.to_string(),
                rejected: false,
            })?;
        let cache_key = format!("{raw}\u{0}{password}");
        if let Ok(cache) = self.decrypted.lock() {
            if let Some((link, at)) = cache.get(&cache_key) {
                if at.elapsed() < DECRYPTED_TTL {
                    return Ok(Some(link.clone()));
                }
            }
        }

        let raw_owned = raw.to_string();
        let password_owned = password.clone();
        let result = crate::shared::task::blocking(move || {
            Ok(decrypt_protected_link(&raw_owned, &password_owned))
        })
        .await?;
        match result {
            Ok(link) => {
                if let Ok(mut cache) = self.decrypted.lock() {
                    if cache.len() >= 64 {
                        cache.clear();
                    }
                    cache.insert(cache_key, (link.clone(), Instant::now()));
                }
                Ok(Some(link))
            }
            Err(PasswordLinkError::WrongPassword) => {
                self.passwords.remove(&key);
                Err(AppError::PasswordRequired {
                    provider: "MEGA",
                    url: raw.to_string(),
                    rejected: true,
                })
            }
            Err(PasswordLinkError::Invalid) => Err(AppError::Validation(
                "invalid MEGA password-protected link".into(),
            )),
        }
    }

    /// Validate a password-protected link without fetching its metadata.
    pub async fn unlock(&self, raw: &str) -> AppResult<()> {
        let _ = self.decrypt_link(raw).await?;
        Ok(())
    }

    pub async fn resolve(&self, raw: &str) -> AppResult<MegaFile> {
        let decrypted = self.decrypt_link(raw).await?;
        let raw = decrypted.as_deref().unwrap_or(raw);
        let key = if let Some(link) = parse_file_link(raw) {
            Self::cache_key(&link)
        } else {
            let link = parse_folder_file_link(raw)
                .ok_or_else(|| AppError::Validation("not a MEGA file link".into()))?;
            format!(
                "{}!{}!{}",
                link.folder_handle, link.file_handle, link.folder_key
            )
        };
        if let Some(file) = self.cached(&key) {
            return Ok(file);
        }
        let resolver = self.clone();
        let url = raw.to_owned();
        self.inflight
            .run(key, async move { resolver.resolve_fresh(&url).await })
            .await
    }

    /// Resolve fresh metadata after a failed stream. This bypasses the
    /// 30-minute file/folder caches used by the normal resolve path.
    pub async fn resolve_fresh(&self, raw: &str) -> AppResult<MegaFile> {
        let decrypted = self.decrypt_link(raw).await?;
        let raw = decrypted.as_deref().unwrap_or(raw);
        if let Some(link) = parse_file_link(raw) {
            let key = Self::cache_key(&link);
            let file = fetch_file(&self.client, &link).await?;
            self.store(key, file.clone());
            return Ok(file);
        }
        let link = parse_folder_file_link(raw)
            .ok_or_else(|| AppError::Validation("not a MEGA file link".into()))?;
        let key = format!(
            "{}!{}!{}",
            link.folder_handle, link.file_handle, link.folder_key
        );
        let file = self.fetch_folder_file_uncached(&link).await?;
        self.store(key, file.clone());
        Ok(file)
    }

    /// Fetch a folder child without reading the 30-minute file cache. Range
    /// streams use this when a cached CDN URL expires.
    pub async fn refresh_folder_file(&self, raw: &str) -> AppResult<MegaFile> {
        let decrypted = self.decrypt_link(raw).await?;
        let raw = decrypted.as_deref().unwrap_or(raw);
        let link = parse_folder_file_link(raw)
            .ok_or_else(|| AppError::Validation("not a MEGA file link".into()))?;
        self.fetch_folder_file_uncached(&link).await
    }

    async fn fetch_folder_file_uncached(&self, link: &MegaFolderFileLink) -> AppResult<MegaFile> {
        let folder = MegaFolderLink {
            handle: link.folder_handle.clone(),
            key: link.folder_key.clone(),
        };
        let files = self.list_folder_with_cache(&folder, false).await?;
        let child = files
            .into_iter()
            .find(|file| file.handle == link.file_handle)
            .ok_or(AppError::NotFound)?;
        let file_key = decode_base64_url(&child.key)
            .ok_or_else(|| AppError::Validation("MEGA file key is invalid".into()))?;
        fetch_folder_file(
            &self.client,
            &link.folder_handle,
            &link.file_handle,
            &file_key,
        )
        .await
    }

    async fn fetch_folder_nodes(&self, link: &MegaFolderLink) -> AppResult<Vec<Value>> {
        let mut last_error = AppError::Unavailable("MEGA did not return the folder".into());
        for attempt in 0..3 {
            let sequence = NEXT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let request = self
                .client
                .post(self.folder_api_url.as_str())
                .query(&[("id", sequence.to_string()), ("n", link.handle.clone())])
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .timeout(API_TIMEOUT)
                .body(json!([{ "a": "f", "c": 1, "r": 1, "ca": 1 }]).to_string());
            let response = request.send().await.map_err(|error| {
                AppError::Network(crate::shared::security::network_error_message(&error))
            })?;
            if !response.status().is_success() {
                return Err(AppError::Unavailable(format!(
                    "MEGA folder request answered HTTP {}",
                    response.status().as_u16()
                )));
            }
            let value: Value = response.json().await.map_err(|error| {
                AppError::InvalidResponse(format!("invalid MEGA folder response: {error}"))
            })?;
            let item = match value {
                Value::Array(mut items) => items.drain(..).next().unwrap_or(Value::Null),
                other => other,
            };
            if let Some(code) = item.as_i64() {
                let error = mega_api_error(code);
                if code == -3 && attempt < 2 {
                    last_error = error;
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    continue;
                }
                return Err(error);
            }
            let nodes = item
                .get("f")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    AppError::InvalidResponse("MEGA folder response has no nodes".into())
                })?
                .clone();
            if nodes.len() > MAX_FOLDER_NODES {
                return Err(AppError::Unavailable(
                    "this MEGA folder is too large to list".into(),
                ));
            }
            return Ok(nodes);
        }
        Err(last_error)
    }

    /// List the files inside a public MEGA folder, recursively walking any
    /// subfolders. Node keys are encrypted with their parent folder's key.
    pub async fn list_folder(&self, link: &MegaFolderLink) -> AppResult<Vec<MegaFolderFile>> {
        self.list_folder_with_cache(link, true).await
    }

    async fn list_folder_with_cache(
        &self,
        link: &MegaFolderLink,
        use_cache: bool,
    ) -> AppResult<Vec<MegaFolderFile>> {
        let cache_key = Self::folder_cache_key(link);
        if use_cache {
            if let Some(files) = self.cached_folder(&cache_key) {
                return Ok(files);
            }
        }
        let root_key = folder_key_from_bytes(
            &decode_base64_url(&link.key)
                .ok_or_else(|| AppError::Validation("MEGA folder key is invalid".into()))?,
        )
        .ok_or_else(|| AppError::Validation("MEGA folder key is invalid".into()))?;

        let nodes = self.fetch_folder_nodes(link).await?;

        let mut folder_keys: HashMap<String, [u8; 16]> = HashMap::new();
        folder_keys.insert(link.handle.clone(), root_key);
        // The API returns the folder's actual node handle separately from the
        // link handle. Identify root nodes (their parent is not in the reply)
        // and seed them with the key from the URL fragment.
        let handles: HashSet<&str> = nodes
            .iter()
            .filter_map(|node| node.get("h").and_then(Value::as_str))
            .collect();
        for node in &nodes {
            let Some(handle) = node.get("h").and_then(Value::as_str) else {
                continue;
            };
            let parent = node.get("p").and_then(Value::as_str).unwrap_or_default();
            if !handles.contains(parent) {
                folder_keys.insert(handle.to_string(), root_key);
            }
        }
        let mut pending = nodes;
        let mut files = Vec::new();
        loop {
            if pending.is_empty() {
                break;
            }
            let mut next = Vec::new();
            let mut progress = false;
            for node in pending.drain(..) {
                let Some(handle) = node.get("h").and_then(Value::as_str) else {
                    continue;
                };
                let node_type = node.get("t").and_then(Value::as_i64).unwrap_or(0);
                let key_field = node.get("k").and_then(Value::as_str).unwrap_or_default();
                let attributes = node.get("a").and_then(Value::as_str);
                let Some((key_bytes, name)) =
                    decrypt_node_key(key_field, node_type, attributes, &folder_keys)
                else {
                    next.push(node);
                    continue;
                };
                if node_type == 1 {
                    if let Some(child_key) = folder_key_from_bytes(&key_bytes) {
                        // The root folder handle keeps the link key: child
                        // node keys tagged with that handle are encrypted
                        // with the link key, not with the root node's key.
                        folder_keys.entry(handle.to_string()).or_insert(child_key);
                    }
                } else if key_bytes.len() == 32 {
                    if files.len() >= MAX_FOLDER_FILES {
                        return Err(AppError::Unavailable(
                            "this MEGA folder has too many files to list".into(),
                        ));
                    }
                    files.push(MegaFolderFile {
                        handle: handle.to_string(),
                        key: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&key_bytes),
                        name,
                    });
                }
                progress = true;
            }
            if !progress {
                break;
            }
            pending = next;
        }
        if use_cache {
            self.store_folder(cache_key, files.clone());
        }
        Ok(files)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn url_key(raw: &str) -> [u8; 16] {
        folder_key_from_bytes(&decode_base64_url(raw).unwrap()).unwrap()
    }

    #[tokio::test]
    async fn lists_compound_mega_folder_keys_from_the_api() {
        let listing = r#"[{"f":[
            {"h":"LQlEFRhZ","p":"vAlyGbIa","t":1,"a":"_3MLLyrWgDUiRojSekwJiwkyd8W5u1VqXGv7aSRH0tg","k":"vAlyGbIa:hyYhUDaxKKykKVyH4HPcwA/LQlEFRhZ:Ps89P1K7L8SsyUp3KINBww"},
            {"h":"GItQmBJS","p":"LQlEFRhZ","t":0,"a":"C61DoZOaSdWUThpY3FBJ8JP6RdGuYtdF-osUW5Zp1o8KnN3_STSVt2hNleke1l45mmnnpHpM8BtCW7Zdkkb35PlY8sfC0w-zyJQTqUgF2gc","k":"vAlyGbIa:nQDLDL-09FWKbpzgOCpviMDCfn-los-19T2RNzOXZ50/LQlEFRhZ:mDTxB1s1B3GSYhiNyNK_kcXJxAKxYhRXCF0DvUNmeHE"},
            {"h":"Sct0zRgD","p":"LQlEFRhZ","t":0,"a":"aQdmPmV0pgHGZcRgSFEGJpQiV6287AYjYJP6fe3G8qkLlTPOrcO_p9p2X2F3YCXTcTri359VMob_UzUcd_1Ia3Im14Z4PunEs0jtFXDKPzs","k":"vAlyGbIa:gwyBGtQh9znwzJg6Vv1mG61t9T-5_RSYgOoQN_FgpHI/LQlEFRhZ:FfVSsRsX2D7hH11HGexmxv6QyRAkux96G7aAp1H71RE"},
            {"h":"mVsmUJSa","p":"LQlEFRhZ","t":0,"a":"jUlxzXgABq3d6DQY1yBbmeczr0V29TbJlIdXJYmyZpkPib_aAHkFFsXPYxwF-lkah6ySRjSIHolRbCxXtg3KPBnwQ6wvpbiL_22NxQxTg-8","k":"vAlyGbIa:SO2RLpQa2m1gJ6dJvNf3Gz10yUytccdni2LXTMfTpKY/LQlEFRhZ:14IEixwLTNwkQ47sQ_yNnXbQ_ryRSvnkQ27LFM4HwyU"}
        ]}]"#;
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/mega"))
            .respond_with(ResponseTemplate::new(200).set_body_string(listing))
            .mount(&server)
            .await;
        let resolver = MegaResolver::with_folder_api_url(
            reqwest::Client::new(),
            &format!("{}/mega", server.uri()),
        );
        let link = crate::infra::providers::mega::parse_folder_link(
            "https://mega.nz/folder/CREzFDTT#BWkWbIj7voywTx7aAPMq1g",
        )
        .unwrap();
        let files = resolver.list_folder(&link).await.unwrap();
        let names: Vec<&str> = files.iter().map(|file| file.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "BellexRemielle_1080p.mp4",
                "BellexRemielle4K_H.264.mp4",
                "BellexRemielle4K_H.265.mp4",
            ]
        );
    }

    #[test]
    fn decrypts_compound_mega_folder_node_keys() {
        // Belle x Remielle folder link: every node key is encoded twice, once
        // for the parent folder and once for the folder-link root. Only the
        // segment whose handle is a known folder key can be decrypted.
        let root_key = url_key("BWkWbIj7voywTx7aAPMq1g");
        let mut folder_keys = HashMap::new();
        folder_keys.insert("LQlEFRhZ".to_string(), root_key);

        let (folder_bytes, folder_name) = decrypt_node_key(
            "vAlyGbIa:hyYhUDaxKKykKVyH4HPcwA/LQlEFRhZ:Ps89P1K7L8SsyUp3KINBww",
            1,
            Some("_3MLLyrWgDUiRojSekwJiwkyd8W5u1VqXGv7aSRH0tg"),
            &folder_keys,
        )
        .unwrap();
        assert_eq!(folder_bytes.len(), 16);
        assert_eq!(folder_name, "BellexRemielle");

        let (file_bytes, file_name) = decrypt_node_key(
            "vAlyGbIa:nQDLDL-09FWKbpzgOCpviMDCfn-los-19T2RNzOXZ50/LQlEFRhZ:mDTxB1s1B3GSYhiNyNK_kcXJxAKxYhRXCF0DvUNmeHE",
            0,
            Some("C61DoZOaSdWUThpY3FBJ8JP6RdGuYtdF-osUW5Zp1o8KnN3_STSVt2hNleke1l45mmnnpHpM8BtCW7Zdkkb35PlY8sfC0w-zyJQTqUgF2gc"),
            &folder_keys,
        )
        .unwrap();
        assert_eq!(file_bytes.len(), 32);
        assert_eq!(file_name, "BellexRemielle_1080p.mp4");
    }

    #[test]
    fn decrypts_single_part_mega_folder_node_keys() {
        let root_key = url_key("XY4HOpTC78AT6BM1XwXIlQ");
        let mut folder_keys = HashMap::new();
        folder_keys.insert("nY81FQDZ".to_string(), root_key);

        let (folder_bytes, folder_name) = decrypt_node_key(
            "nY81FQDZ:4ucASU92b7NnSWW1U0YoWA",
            1,
            Some("UR7XtLmpyuNjfm2_37nmCFwrryCQ6wojiYe8f5GzK4o"),
            &folder_keys,
        )
        .unwrap();
        assert_eq!(folder_bytes.len(), 16);
        assert_eq!(folder_name, "CitlaliVik");

        let (file_bytes, file_name) = decrypt_node_key(
            "nY81FQDZ:VkFSKJIjIGFfzdlpXiNrvO9E0ntpLdN3rfFzdMYRZSY",
            0,
            Some("7-G5n56BCv1tlp7D-qcpLtbbLHaETp2akVcTfiEJMgL_pZHL6axTSyKsPRolkOYOvooXb-68wofjAwi0fZkLwrmgFR6roUkPzxROxOWBibo"),
            &folder_keys,
        )
        .unwrap();
        assert_eq!(file_bytes.len(), 32);
        assert_eq!(file_name, "CitlaliVik1080p.mp4");
    }
}
