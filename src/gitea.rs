use std::sync::OnceLock;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, USER_AGENT};
use reqwest::Method;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};

use crate::error::{AppError, Result};

const GITHUB_API_VERSION: &str = "2022-11-28";

fn shared_http_client() -> Result<reqwest::Client> {
    static CLIENT: OnceLock<std::result::Result<reqwest::Client, String>> = OnceLock::new();
    let res = CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(30))
            .pool_idle_timeout(std::time::Duration::from_secs(90))
            .tcp_keepalive(std::time::Duration::from_secs(60))
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))
    });
    match res {
        Ok(c) => Ok(c.clone()),
        Err(msg) => Err(AppError::Internal(msg.clone())),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ForgeProvider {
    Gitea,
    GitHub,
}

impl ForgeProvider {
    pub fn from_str_opt(raw: Option<&str>) -> Option<Self> {
        let s = raw?.trim().to_ascii_lowercase();
        match s.as_str() {
            "github" | "gh" => Some(Self::GitHub),
            "gitea" | "forgejo" => Some(Self::Gitea),
            _ => None,
        }
    }

    pub fn detect_from_url(url: &str) -> Self {
        let host = extract_url_host(url);
        if matches!(host.as_str(), "github.com" | "www.github.com" | "api.github.com") {
            Self::GitHub
        } else {
            Self::Gitea
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Gitea => "gitea",
            Self::GitHub => "github",
        }
    }

    pub fn display_name(&self) -> &'static str {
        match self {
            Self::Gitea => "Gitea",
            Self::GitHub => "GitHub",
        }
    }
}

pub fn extract_url_host(url: &str) -> String {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    let authority = rest.split('/').next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    if host_port.starts_with('[') {
        host_port
            .split(']')
            .next()
            .unwrap_or("")
            .trim_start_matches('[')
            .to_ascii_lowercase()
    } else {
        host_port
            .split(':')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
    }
}

fn de_null_default<'de, D, T>(deserializer: D) -> std::result::Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Clone)]
pub struct GiteaClient {
    http: reqwest::Client,
    headers: HeaderMap,
    provider: ForgeProvider,
    base_url: String,
    api_base: String,
    public_url: Option<String>,
}

impl GiteaClient {
    #[allow(dead_code)]
    pub fn new(base_url: &str, token: &str, public_url: Option<String>) -> Result<Self> {
        let provider = ForgeProvider::detect_from_url(base_url);
        Self::new_with_provider(base_url, token, public_url, provider)
    }

    pub fn new_with_provider(
        base_url: &str,
        token: &str,
        public_url: Option<String>,
        provider: ForgeProvider,
    ) -> Result<Self> {
        let raw_url = base_url.trim().trim_end_matches('/');
        if raw_url.is_empty()
            || (!raw_url.starts_with("http://") && !raw_url.starts_with("https://"))
        {
            return Err(AppError::BadRequest(format!(
                "Invalid {} URL (must start with http:// or https://)",
                provider.display_name()
            )));
        }
        let token = token.trim();
        if token.is_empty() {
            return Err(AppError::Unauthorized(format!(
                "Missing {} API token",
                provider.display_name()
            )));
        }

        let (normalized_base, api_base) = match provider {
            ForgeProvider::Gitea => {
                let clean = raw_url
                    .strip_suffix("/api/v1")
                    .unwrap_or(raw_url)
                    .trim_end_matches('/')
                    .to_string();
                let api = format!("{clean}/api/v1");
                (clean, api)
            }
            ForgeProvider::GitHub => {
                let host = extract_url_host(raw_url);
                if matches!(host.as_str(), "github.com" | "www.github.com" | "api.github.com") {
                    (
                        "https://github.com".to_string(),
                        "https://api.github.com".to_string(),
                    )
                } else if let Some(stripped) = raw_url.strip_suffix("/api/v3") {
                    (
                        stripped.trim_end_matches('/').to_string(),
                        raw_url.to_string(),
                    )
                } else {
                    (raw_url.to_string(), format!("{raw_url}/api/v3"))
                }
            }
        };

        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT, HeaderValue::from_static("markpr/0.1.0"));
        match provider {
            ForgeProvider::Gitea => {
                headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
                let auth_val = HeaderValue::from_str(&format!("token {token}"))
                    .map_err(|_| AppError::BadRequest("Invalid token characters".into()))?;
                headers.insert(AUTHORIZATION, auth_val);
            }
            ForgeProvider::GitHub => {
                headers.insert(
                    ACCEPT,
                    HeaderValue::from_static("application/vnd.github+json"),
                );
                headers.insert(
                    "X-GitHub-Api-Version",
                    HeaderValue::from_static(GITHUB_API_VERSION),
                );
                let auth_val = HeaderValue::from_str(&format!("Bearer {token}"))
                    .map_err(|_| AppError::BadRequest("Invalid token characters".into()))?;
                headers.insert(AUTHORIZATION, auth_val);
            }
        }

        let http = shared_http_client()?;

        Ok(Self {
            http,
            headers,
            provider,
            base_url: normalized_base,
            api_base,
            public_url: public_url.map(|u| u.trim_end_matches('/').to_string()),
        })
    }

    pub fn provider(&self) -> ForgeProvider {
        self.provider
    }

    pub fn rewrite_html_url(&self, url: &str) -> String {
        if self.provider == ForgeProvider::Gitea {
            if let Some(ref pub_url) = self.public_url {
                if let Some(rest) = url.strip_prefix(&self.base_url) {
                    return format!("{pub_url}{rest}");
                }
            }
        }
        url.to_string()
    }

    fn api_url(&self, path: &str) -> String {
        format!("{}{}", self.api_base, path)
    }

    fn extract_error_message(&self, status: reqwest::StatusCode, text: &str) -> String {
        if let Ok(v) = serde_json::from_str::<Value>(text) {
            let main_msg = v
                .get("message")
                .and_then(|m| m.as_str())
                .map(|s| s.to_string());
            let detail = v.get("errors").and_then(|arr| arr.as_array()).and_then(|a| {
                let parts: Vec<String> = a
                    .iter()
                    .filter_map(|item| {
                        if let Some(s) = item.as_str() {
                            Some(s.to_string())
                        } else {
                            item.get("message")
                                .and_then(|m| m.as_str())
                                .map(|s| s.to_string())
                        }
                    })
                    .collect();
                if parts.is_empty() {
                    None
                } else {
                    Some(parts.join("; "))
                }
            });
            match (main_msg, detail) {
                (Some(m), Some(d)) if !d.is_empty() => return format!("{m}: {d}"),
                (Some(m), _) => return m,
                _ => {}
            }
        }
        if text.trim().is_empty() {
            status.to_string()
        } else {
            text.chars().take(240).collect()
        }
    }

    async fn request_json<T: for<'de> Deserialize<'de>>(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<T> {
        let url = self.api_url(path);
        let mut req = self.http.request(method, &url).headers(self.headers.clone());
        if let Some(b) = body {
            req = req.json(b);
        }
        let pname = self.provider.display_name();
        let resp = req.send().await.map_err(|e| {
            AppError::Upstream(502, format!("Cannot reach {pname} at {}: {e}", self.api_base))
        })?;
        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| AppError::Internal(format!("Failed to read {pname} response: {e}")))?;
        if !status.is_success() {
            let msg = self.extract_error_message(status, &text);
            if status.as_u16() == 401 {
                return Err(AppError::Unauthorized(format!("{pname} auth failed: {msg}")));
            }
            if status.as_u16() == 404 {
                return Err(AppError::NotFound(format!("Not found in {pname}: {msg}")));
            }
            return Err(AppError::Upstream(status.as_u16(), msg));
        }

        serde_json::from_str(&text).map_err(|e| {
            AppError::Internal(format!(
                "Failed to parse {pname} JSON from {path}: {e} (body prefix: {})",
                text.chars().take(200).collect::<String>()
            ))
        })
    }

    async fn request_empty(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<()> {
        let url = self.api_url(path);
        let mut req = self.http.request(method, &url).headers(self.headers.clone());
        if let Some(b) = body {
            req = req.json(b);
        }
        let pname = self.provider.display_name();
        let resp = req.send().await.map_err(|e| {
            AppError::Upstream(502, format!("Cannot reach {pname} at {}: {e}", self.api_base))
        })?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            let msg = self.extract_error_message(status, &text);
            if status.as_u16() == 401 {
                return Err(AppError::Unauthorized(format!("{pname} auth failed: {msg}")));
            }
            if status.as_u16() == 404 {
                return Err(AppError::NotFound(format!("Not found in {pname}: {msg}")));
            }
            return Err(AppError::Upstream(status.as_u16(), msg));
        }
        Ok(())
    }

    pub async fn version(&self) -> Result<String> {
        match self.provider {
            ForgeProvider::Gitea => {
                #[derive(Deserialize)]
                struct V {
                    version: String,
                }
                let v: V = self.request_json(Method::GET, "/version", None).await?;
                Ok(v.version)
            }
            ForgeProvider::GitHub => Ok(format!("API {GITHUB_API_VERSION}")),
        }
    }

    pub async fn current_user(&self) -> Result<GiteaUser> {
        self.request_json(Method::GET, "/user", None).await
    }

    pub async fn list_repos(&self) -> Result<Vec<GiteaRepo>> {
        let mut repos: Vec<GiteaRepo> = match self.provider {
            ForgeProvider::Gitea => {
                self.request_json(Method::GET, "/user/repos?limit=100&page=1", None)
                    .await?
            }
            ForgeProvider::GitHub => {
                let (page1_res, page2_res) = tokio::join!(
                    self.request_json::<Vec<GiteaRepo>>(
                        Method::GET,
                        "/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member&page=1",
                        None,
                    ),
                    self.request_json::<Vec<GiteaRepo>>(
                        Method::GET,
                        "/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member&page=2",
                        None,
                    ),
                );
                let mut page1 = page1_res?;
                if page1.len() == 100 {
                    if let Ok(page2) = page2_res {
                        for r in page2 {
                            if !page1.iter().any(|existing| existing.id == r.id) {
                                page1.push(r);
                            }
                        }
                    }
                }
                page1
            }
        };
        for r in &mut repos {
            r.html_url = self.rewrite_html_url(&r.html_url);
        }
        repos.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(repos)
    }

    pub async fn get_repo(&self, owner: &str, repo: &str) -> Result<GiteaRepo> {
        let mut r: GiteaRepo = self
            .request_json(
                Method::GET,
                &format!("/repos/{}/{}", encode_seg(owner), encode_seg(repo)),
                None,
            )
            .await?;
        r.html_url = self.rewrite_html_url(&r.html_url);
        Ok(r)
    }

    pub async fn list_branches(&self, owner: &str, repo: &str) -> Result<Vec<GiteaBranch>> {
        let query = match self.provider {
            ForgeProvider::Gitea => "limit=100",
            ForgeProvider::GitHub => "per_page=100",
        };
        self.request_json(
            Method::GET,
            &format!(
                "/repos/{}/{}/branches?{query}",
                encode_seg(owner),
                encode_seg(repo)
            ),
            None,
        )
        .await
    }

    pub async fn get_tree(&self, owner: &str, repo: &str, git_ref: &str) -> Result<Vec<TreeEntry>> {
        #[derive(Deserialize)]
        struct TreeResp {
            #[serde(default)]
            tree: Vec<TreeEntry>,
        }
        let path = format!(
            "/repos/{}/{}/git/trees/{}?recursive=1",
            encode_seg(owner),
            encode_seg(repo),
            encode_seg(git_ref)
        );
        match self.request_json::<TreeResp>(Method::GET, &path, None).await {
            Ok(resp) => Ok(resp.tree),
            // GitHub returns 409 Conflict for completely empty repositories
            Err(AppError::Upstream(409, _)) if self.provider == ForgeProvider::GitHub => Ok(vec![]),
            Err(e) => Err(e),
        }
    }

    async fn get_github_blob_base64(&self, owner: &str, repo: &str, sha: &str) -> Result<Vec<u8>> {
        #[derive(Deserialize)]
        struct BlobResp {
            #[serde(default, deserialize_with = "de_null_default")]
            content: String,
        }
        let blob: BlobResp = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/git/blobs/{}",
                    encode_seg(owner),
                    encode_seg(repo),
                    encode_seg(sha)
                ),
                None,
            )
            .await?;
        let b64_clean: String = blob
            .content
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        BASE64
            .decode(&b64_clean)
            .map_err(|e| AppError::Internal(format!("Invalid base64 blob from GitHub: {e}")))
    }

    pub async fn get_file(
        &self,
        owner: &str,
        repo: &str,
        path: &str,
        git_ref: Option<&str>,
    ) -> Result<FileContent> {
        let encoded_path = encode_repo_path(path);
        let q = match git_ref {
            Some(r) if !r.is_empty() => format!("?ref={}", urlencoding::encode(r)),
            _ => String::new(),
        };
        let raw: GiteaContentResp = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/contents/{}{}",
                    encode_seg(owner),
                    encode_seg(repo),
                    encoded_path,
                    q
                ),
                None,
            )
            .await?;

        let b64_clean: String = raw
            .content
            .unwrap_or_default()
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();

        let bytes = if b64_clean.is_empty()
            && raw.size > 0
            && !raw.sha.is_empty()
            && self.provider == ForgeProvider::GitHub
        {
            // GitHub /contents omits inline base64 for files larger than 1 MB; fetch Git Blob instead
            self.get_github_blob_base64(owner, repo, &raw.sha).await?
        } else {
            BASE64.decode(&b64_clean).map_err(|e| {
                AppError::Internal(format!(
                    "Invalid base64 content from {}: {e}",
                    self.provider.display_name()
                ))
            })?
        };
        let text = String::from_utf8_lossy(&bytes).to_string();

        Ok(FileContent {
            name: raw.name,
            path: raw.path,
            sha: raw.sha,
            size: raw.size,
            html_url: self.rewrite_html_url(&raw.html_url.unwrap_or_default()),
            content: text,
        })
    }

    pub async fn get_raw_bytes(
        &self,
        owner: &str,
        repo: &str,
        path: &str,
        git_ref: Option<&str>,
    ) -> Result<(Vec<u8>, String)> {
        let encoded_path = encode_repo_path(path);
        let q = match git_ref {
            Some(r) if !r.is_empty() => format!("?ref={}", urlencoding::encode(r)),
            _ => String::new(),
        };
        let guessed_ct = mime_guess::from_path(path)
            .first_or_octet_stream()
            .to_string();

        match self.provider {
            ForgeProvider::Gitea => {
                let url = self.api_url(&format!(
                    "/repos/{}/{}/raw/{}{}",
                    encode_seg(owner),
                    encode_seg(repo),
                    encoded_path,
                    q
                ));
                let resp = self
                    .http
                    .get(&url)
                    .headers(self.headers.clone())
                    .send()
                    .await
                    .map_err(|e| AppError::Upstream(502, format!("Cannot reach Gitea: {e}")))?;
                let status = resp.status();
                if !status.is_success() {
                    if status.as_u16() == 404 {
                        return Err(AppError::NotFound(format!("Asset not found: {path}")));
                    }
                    return Err(AppError::Upstream(status.as_u16(), status.to_string()));
                }
                let content_type = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string())
                    .unwrap_or(guessed_ct);
                let bytes = resp
                    .bytes()
                    .await
                    .map_err(|e| AppError::Internal(format!("Failed reading asset bytes: {e}")))?
                    .to_vec();
                Ok((bytes, content_type))
            }
            ForgeProvider::GitHub => {
                let url = self.api_url(&format!(
                    "/repos/{}/{}/contents/{}{}",
                    encode_seg(owner),
                    encode_seg(repo),
                    encoded_path,
                    q
                ));
                let mut raw_headers = self.headers.clone();
                raw_headers.insert(
                    ACCEPT,
                    HeaderValue::from_static("application/vnd.github.raw+json"),
                );
                let resp = self
                    .http
                    .get(&url)
                    .headers(raw_headers)
                    .send()
                    .await
                    .map_err(|e| AppError::Upstream(502, format!("Cannot reach GitHub: {e}")))?;
                let status = resp.status();
                if status.is_success() {
                    let header_ct = resp
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .map(|s| s.to_string());
                    let content_type = match header_ct {
                        Some(ref ct)
                            if !ct.starts_with("application/octet-stream")
                                && !ct.starts_with("application/vnd.github") =>
                        {
                            ct.clone()
                        }
                        _ => guessed_ct,
                    };
                    let bytes = resp
                        .bytes()
                        .await
                        .map_err(|e| {
                            AppError::Internal(format!("Failed reading asset bytes: {e}"))
                        })?
                        .to_vec();
                    return Ok((bytes, content_type));
                }

                if status.as_u16() == 404 {
                    return Err(AppError::NotFound(format!("Asset not found: {path}")));
                }

                // GitHub /contents returns 403 `too_large` for binary files > 1 MB; fallback to Git Blob API
                if status.as_u16() == 403 {
                    let target_ref = match git_ref.filter(|r| !r.is_empty()) {
                        Some(r) => r.to_string(),
                        None => self.get_repo(owner, repo).await?.default_branch,
                    };
                    let clean_target = path.trim_start_matches('/');
                    let tree = self.get_tree(owner, repo, &target_ref).await?;
                    if let Some(entry) = tree
                        .into_iter()
                        .find(|e| e.entry_type == "blob" && e.path == clean_target)
                    {
                        let bytes = self.get_github_blob_base64(owner, repo, &entry.sha).await?;
                        return Ok((bytes, guessed_ct));
                    }
                }

                let text = resp.text().await.unwrap_or_default();
                let msg = self.extract_error_message(status, &text);
                Err(AppError::Upstream(status.as_u16(), msg))
            }
        }
    }

    async fn get_github_branch_sha(&self, owner: &str, repo: &str, branch: &str) -> Result<String> {
        #[derive(Deserialize)]
        struct RefObj {
            sha: String,
        }
        #[derive(Deserialize)]
        struct RefResp {
            object: RefObj,
        }
        let encoded_branch = encode_repo_path(branch);
        let resp: RefResp = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/git/ref/heads/{}",
                    encode_seg(owner),
                    encode_seg(repo),
                    encoded_branch
                ),
                None,
            )
            .await?;
        Ok(resp.object.sha)
    }

    async fn create_github_branch(
        &self,
        owner: &str,
        repo: &str,
        base_branch: &str,
        new_branch: &str,
    ) -> Result<()> {
        let base_sha = self.get_github_branch_sha(owner, repo, base_branch).await?;
        let payload = json!({
            "ref": format!("refs/heads/{}", new_branch.trim_start_matches("refs/heads/")),
            "sha": base_sha,
        });
        let _: Value = self
            .request_json(
                Method::POST,
                &format!(
                    "/repos/{}/{}/git/refs",
                    encode_seg(owner),
                    encode_seg(repo)
                ),
                Some(&payload),
            )
            .await?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn commit_file(
        &self,
        owner: &str,
        repo: &str,
        path: &str,
        content: &str,
        message: &str,
        sha: Option<&str>,
        branch: &str,
        new_branch: Option<&str>,
    ) -> Result<CommitFileResult> {
        let encoded_path = encode_repo_path(path);
        let b64 = BASE64.encode(content.as_bytes());

        let (method, payload) = match self.provider {
            ForgeProvider::Gitea => {
                let mut payload = json!({
                    "content": b64,
                    "message": message,
                    "branch": branch,
                });
                if let Some(s) = sha.filter(|s| !s.is_empty()) {
                    payload["sha"] = json!(s);
                }
                if let Some(nb) = new_branch.filter(|s| !s.is_empty()) {
                    payload["new_branch"] = json!(nb);
                }
                // Gitea PUT updates if sha is set; POST creates a new file
                let method = if sha.filter(|s| !s.is_empty()).is_some() {
                    Method::PUT
                } else {
                    Method::POST
                };
                (method, payload)
            }
            ForgeProvider::GitHub => {
                let target_branch = if let Some(nb) = new_branch.filter(|s| !s.is_empty()) {
                    self.create_github_branch(owner, repo, branch, nb).await?;
                    nb
                } else {
                    branch
                };
                let mut payload = json!({
                    "content": b64,
                    "message": message,
                    "branch": target_branch,
                });
                if let Some(s) = sha.filter(|s| !s.is_empty()) {
                    payload["sha"] = json!(s);
                }
                // GitHub uses PUT for both create and update on /contents/{path}
                (Method::PUT, payload)
            }
        };

        let resp: Value = self
            .request_json(
                method,
                &format!(
                    "/repos/{}/{}/contents/{}",
                    encode_seg(owner),
                    encode_seg(repo),
                    encoded_path
                ),
                Some(&payload),
            )
            .await?;

        let new_sha = resp
            .pointer("/content/sha")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let commit_sha = resp
            .pointer("/commit/sha")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let html_url = resp
            .pointer("/commit/html_url")
            .and_then(|v| v.as_str())
            .map(|u| self.rewrite_html_url(u))
            .unwrap_or_default();

        Ok(CommitFileResult {
            file_sha: new_sha,
            commit_sha,
            html_url,
        })
    }

    pub async fn list_pulls(
        &self,
        owner: &str,
        repo: &str,
        state: &str,
    ) -> Result<Vec<GiteaPullRequest>> {
        let path = match self.provider {
            ForgeProvider::Gitea => format!(
                "/repos/{}/{}/pulls?state={}&limit=50",
                encode_seg(owner),
                encode_seg(repo),
                urlencoding::encode(state)
            ),
            ForgeProvider::GitHub => format!(
                "/repos/{}/{}/pulls?state={}&per_page=50&sort=updated&direction=desc",
                encode_seg(owner),
                encode_seg(repo),
                urlencoding::encode(state)
            ),
        };
        let raw_pulls: Vec<RawPullRequest> = self.request_json(Method::GET, &path, None).await?;
        Ok(raw_pulls
            .into_iter()
            .map(|p| p.into_pr(self))
            .collect())
    }

    pub async fn get_pull(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
    ) -> Result<GiteaPullRequest> {
        let raw: RawPullRequest = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/pulls/{index}",
                    encode_seg(owner),
                    encode_seg(repo)
                ),
                None,
            )
            .await?;
        Ok(raw.into_pr(self))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_pull(
        &self,
        owner: &str,
        repo: &str,
        title: &str,
        body: &str,
        head: &str,
        base: &str,
        draft: bool,
    ) -> Result<GiteaPullRequest> {
        let payload = match self.provider {
            ForgeProvider::Gitea => {
                let effective_title = if draft && !title.starts_with("WIP:") {
                    format!("WIP: {title}")
                } else {
                    title.to_string()
                };
                json!({
                    "title": effective_title,
                    "body": body,
                    "head": head,
                    "base": base,
                })
            }
            ForgeProvider::GitHub => json!({
                "title": title,
                "body": body,
                "head": head,
                "base": base,
                "draft": draft,
            }),
        };
        let raw: RawPullRequest = self
            .request_json(
                Method::POST,
                &format!("/repos/{}/{}/pulls", encode_seg(owner), encode_seg(repo)),
                Some(&payload),
            )
            .await?;
        Ok(raw.into_pr(self))
    }

    pub async fn list_pull_files(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
    ) -> Result<Vec<GiteaPullFile>> {
        match self.provider {
            ForgeProvider::Gitea => {
                self.request_json(
                    Method::GET,
                    &format!(
                        "/repos/{}/{}/pulls/{index}/files?limit=200",
                        encode_seg(owner),
                        encode_seg(repo)
                    ),
                    None,
                )
                .await
            }
            ForgeProvider::GitHub => {
                let mut all = Vec::new();
                for page in 1..=3 {
                    let batch: Vec<GiteaPullFile> = self
                        .request_json(
                            Method::GET,
                            &format!(
                                "/repos/{}/{}/pulls/{index}/files?per_page=100&page={page}",
                                encode_seg(owner),
                                encode_seg(repo)
                            ),
                            None,
                        )
                        .await?;
                    let count = batch.len();
                    all.extend(batch);
                    if count < 100 {
                        break;
                    }
                }
                Ok(all)
            }
        }
    }

    pub async fn list_pull_commits(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
    ) -> Result<Vec<GiteaPullCommit>> {
        let query = match self.provider {
            ForgeProvider::Gitea => "limit=100",
            ForgeProvider::GitHub => "per_page=100",
        };
        let raw: Vec<RawPullCommit> = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/pulls/{index}/commits?{query}",
                    encode_seg(owner),
                    encode_seg(repo)
                ),
                None,
            )
            .await?;
        Ok(raw.into_iter().map(RawPullCommit::into_commit).collect())
    }

    pub async fn list_pull_reviews(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
    ) -> Result<Vec<GiteaPullReview>> {
        let suffix = match self.provider {
            ForgeProvider::Gitea => "",
            ForgeProvider::GitHub => "?per_page=100",
        };
        self.request_json(
            Method::GET,
            &format!(
                "/repos/{}/{}/pulls/{index}/reviews{suffix}",
                encode_seg(owner),
                encode_seg(repo)
            ),
            None,
        )
        .await
    }

    pub async fn list_review_comments(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
        review_id: u64,
    ) -> Result<Vec<GiteaReviewComment>> {
        let suffix = match self.provider {
            ForgeProvider::Gitea => "",
            ForgeProvider::GitHub => "?per_page=100",
        };
        let raw: Vec<RawReviewComment> = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/pulls/{index}/reviews/{review_id}/comments{suffix}",
                    encode_seg(owner),
                    encode_seg(repo)
                ),
                None,
            )
            .await?;
        Ok(raw.into_iter().map(|c| c.into_comment(self)).collect())
    }

    /// Fetch all inline PR review comments across reviews.
    /// Uses a single `/pulls/{index}/comments` call on GitHub, and per-review queries on Gitea.
    pub async fn list_all_pull_review_comments(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
        reviews: &[GiteaPullReview],
    ) -> Vec<GiteaReviewComment> {
        match self.provider {
            ForgeProvider::Gitea => {
                let mut all = Vec::new();
                for rev in reviews {
                    if let Ok(comments) = self.list_review_comments(owner, repo, index, rev.id).await
                    {
                        all.extend(comments);
                    }
                }
                all
            }
            ForgeProvider::GitHub => {
                let raw: Vec<RawReviewComment> = self
                    .request_json(
                        Method::GET,
                        &format!(
                            "/repos/{}/{}/pulls/{index}/comments?per_page=100",
                            encode_seg(owner),
                            encode_seg(repo)
                        ),
                        None,
                    )
                    .await
                    .unwrap_or_default();
                raw.into_iter().map(|c| c.into_comment(self)).collect()
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_pull_review(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
        event: &str,
        body: &str,
        commit_id: Option<&str>,
        comments: Vec<CreateReviewCommentInput>,
    ) -> Result<GiteaPullReview> {
        let payload = match self.provider {
            ForgeProvider::Gitea => {
                let mut p = json!({
                    "event": event,
                    "body": body,
                    "comments": comments,
                });
                if let Some(sha) = commit_id.filter(|s| !s.is_empty()) {
                    p["commit_id"] = json!(sha);
                }
                p
            }
            ForgeProvider::GitHub => {
                let gh_event = match event.to_ascii_uppercase().as_str() {
                    "APPROVED" | "APPROVE" => "APPROVE",
                    "REQUEST_CHANGES" => "REQUEST_CHANGES",
                    _ => "COMMENT",
                };
                let mut p = json!({
                    "event": gh_event,
                    "body": body,
                });
                if let Some(sha) = commit_id.filter(|s| !s.is_empty()) {
                    p["commit_id"] = json!(sha);
                }
                if !comments.is_empty() {
                    let gh_comments: Vec<Value> = comments
                        .into_iter()
                        .filter_map(|c| {
                            if c.new_position > 0 {
                                Some(json!({
                                    "path": c.path,
                                    "body": c.body,
                                    "line": c.new_position,
                                    "side": "RIGHT",
                                }))
                            } else if c.old_position > 0 {
                                Some(json!({
                                    "path": c.path,
                                    "body": c.body,
                                    "line": c.old_position,
                                    "side": "LEFT",
                                }))
                            } else {
                                None
                            }
                        })
                        .collect();
                    if !gh_comments.is_empty() {
                        p["comments"] = json!(gh_comments);
                    }
                }
                p
            }
        };

        self.request_json(
            Method::POST,
            &format!(
                "/repos/{}/{}/pulls/{index}/reviews",
                encode_seg(owner),
                encode_seg(repo)
            ),
            Some(&payload),
        )
        .await
    }

    pub async fn merge_pull(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
        method: &str,
        message: Option<&str>,
        delete_branch: bool,
    ) -> Result<()> {
        match self.provider {
            ForgeProvider::Gitea => {
                let mut payload = json!({
                    "Do": method,
                    "delete_branch_after_merge": delete_branch,
                });
                if let Some(msg) = message.filter(|m| !m.trim().is_empty()) {
                    payload["MergeMessageField"] = json!(msg);
                }
                self.request_empty(
                    Method::POST,
                    &format!(
                        "/repos/{}/{}/pulls/{index}/merge",
                        encode_seg(owner),
                        encode_seg(repo)
                    ),
                    Some(&payload),
                )
                .await
            }
            ForgeProvider::GitHub => {
                // Capture same-repo head branch before merging if caller asked to delete it
                let head_to_delete = if delete_branch {
                    self.get_pull(owner, repo, index).await.ok().and_then(|pr| {
                        let same_repo = pr
                            .head
                            .label
                            .split_once(':')
                            .map(|(head_owner, _)| head_owner.eq_ignore_ascii_case(owner))
                            .unwrap_or(true);
                        if same_repo && !pr.head.git_ref.is_empty() && pr.head.git_ref != pr.base.git_ref {
                            Some(pr.head.git_ref)
                        } else {
                            None
                        }
                    })
                } else {
                    None
                };

                let mut payload = json!({
                    "merge_method": method,
                });
                if let Some(msg) = message.filter(|m| !m.trim().is_empty()) {
                    payload["commit_message"] = json!(msg);
                }
                self.request_empty(
                    Method::PUT,
                    &format!(
                        "/repos/{}/{}/pulls/{index}/merge",
                        encode_seg(owner),
                        encode_seg(repo)
                    ),
                    Some(&payload),
                )
                .await?;

                if let Some(head_ref) = head_to_delete {
                    let _ = self
                        .request_empty(
                            Method::DELETE,
                            &format!(
                                "/repos/{}/{}/git/refs/heads/{}",
                                encode_seg(owner),
                                encode_seg(repo),
                                encode_repo_path(&head_ref)
                            ),
                            None,
                        )
                        .await;
                }
                Ok(())
            }
        }
    }

    pub async fn list_issues(
        &self,
        owner: &str,
        repo: &str,
        state: &str,
    ) -> Result<Vec<GiteaIssue>> {
        let path = match self.provider {
            ForgeProvider::Gitea => format!(
                "/repos/{}/{}/issues?type=issues&state={}&limit=100",
                encode_seg(owner),
                encode_seg(repo),
                urlencoding::encode(state)
            ),
            ForgeProvider::GitHub => format!(
                "/repos/{}/{}/issues?state={}&per_page=100",
                encode_seg(owner),
                encode_seg(repo),
                urlencoding::encode(state)
            ),
        };
        let raw_issues: Vec<RawIssue> = self.request_json(Method::GET, &path, None).await?;
        let mut issues = Vec::with_capacity(raw_issues.len());
        for raw in raw_issues {
            // GitHub /issues includes Pull Requests (marked with a `pull_request` object)
            if self.provider == ForgeProvider::GitHub && raw.pull_request.is_some() {
                continue;
            }
            issues.push(raw.into_issue(self));
        }
        Ok(issues)
    }

    pub async fn create_issue(
        &self,
        owner: &str,
        repo: &str,
        title: &str,
        body: &str,
        labels: Vec<LabelRef>,
    ) -> Result<GiteaIssue> {
        let mut payload = json!({
            "title": title,
            "body": body,
        });
        if !labels.is_empty() {
            match self.provider {
                ForgeProvider::Gitea => {
                    let ids: Vec<u64> = labels.into_iter().map(|l| l.id).collect();
                    payload["labels"] = json!(ids);
                }
                ForgeProvider::GitHub => {
                    let names: Vec<String> = labels.into_iter().map(|l| l.name).collect();
                    payload["labels"] = json!(names);
                }
            }
        }
        let raw: RawIssue = self
            .request_json(
                Method::POST,
                &format!("/repos/{}/{}/issues", encode_seg(owner), encode_seg(repo)),
                Some(&payload),
            )
            .await?;
        Ok(raw.into_issue(self))
    }

    pub async fn update_issue_state(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
        state: &str,
    ) -> Result<GiteaIssue> {
        let payload = json!({ "state": state });
        let raw: RawIssue = self
            .request_json(
                Method::PATCH,
                &format!(
                    "/repos/{}/{}/issues/{index}",
                    encode_seg(owner),
                    encode_seg(repo)
                ),
                Some(&payload),
            )
            .await?;
        Ok(raw.into_issue(self))
    }

    pub async fn list_issue_comments(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
    ) -> Result<Vec<GiteaIssueComment>> {
        let suffix = match self.provider {
            ForgeProvider::Gitea => "",
            ForgeProvider::GitHub => "?per_page=100",
        };
        let mut comments: Vec<GiteaIssueComment> = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/issues/{index}/comments{suffix}",
                    encode_seg(owner),
                    encode_seg(repo)
                ),
                None,
            )
            .await?;
        for c in &mut comments {
            if let Some(ref u) = c.html_url {
                c.html_url = Some(self.rewrite_html_url(u));
            }
        }
        Ok(comments)
    }

    pub async fn create_issue_comment(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
        body: &str,
    ) -> Result<GiteaIssueComment> {
        let payload = json!({ "body": body });
        let mut c: GiteaIssueComment = self
            .request_json(
                Method::POST,
                &format!(
                    "/repos/{}/{}/issues/{index}/comments",
                    encode_seg(owner),
                    encode_seg(repo)
                ),
                Some(&payload),
            )
            .await?;
        if let Some(ref u) = c.html_url {
            c.html_url = Some(self.rewrite_html_url(u));
        }
        Ok(c)
    }

    pub async fn ensure_markpr_label(&self, owner: &str, repo: &str) -> Option<LabelRef> {
        #[derive(Deserialize)]
        struct Label {
            id: u64,
            name: String,
        }
        let query = match self.provider {
            ForgeProvider::Gitea => "limit=100",
            ForgeProvider::GitHub => "per_page=100",
        };
        if let Ok(labels) = self
            .request_json::<Vec<Label>>(
                Method::GET,
                &format!(
                    "/repos/{}/{}/labels?{query}",
                    encode_seg(owner),
                    encode_seg(repo)
                ),
                None,
            )
            .await
        {
            if let Some(found) = labels.into_iter().find(|l| l.name == "markpr") {
                return Some(LabelRef {
                    id: found.id,
                    name: found.name,
                });
            }
        }
        let color = match self.provider {
            ForgeProvider::Gitea => "#4f46e5",
            // GitHub strictly rejects a leading '#' in label hex color codes
            ForgeProvider::GitHub => "4f46e5",
        };
        let payload = json!({
            "name": "markpr",
            "color": color,
            "description": "Document review annotations created via MarkPR",
        });
        self.request_json::<Label>(
            Method::POST,
            &format!("/repos/{}/{}/labels", encode_seg(owner), encode_seg(repo)),
            Some(&payload),
        )
        .await
        .ok()
        .map(|l| LabelRef {
            id: l.id,
            name: l.name,
        })
    }
}

#[derive(Debug, Clone)]
pub struct LabelRef {
    pub id: u64,
    pub name: String,
}

fn encode_seg(s: &str) -> String {
    urlencoding::encode(s).into_owned()
}

fn encode_repo_path(path: &str) -> String {
    path.trim_start_matches('/')
        .split('/')
        .map(|seg| urlencoding::encode(seg).into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaUser {
    pub id: u64,
    pub login: String,
    #[serde(default, alias = "name", deserialize_with = "de_null_default")]
    pub full_name: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub avatar_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaRepo {
    pub id: u64,
    pub name: String,
    pub full_name: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub description: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub private: bool,
    #[serde(default = "default_branch", deserialize_with = "de_default_branch")]
    pub default_branch: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub html_url: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub updated_at: String,
    pub owner: GiteaUser,
}

fn default_branch() -> String {
    "main".into()
}

fn de_default_branch<'de, D>(deserializer: D) -> std::result::Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?
        .filter(|s| !s.is_empty())
        .unwrap_or_else(default_branch))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaBranch {
    pub name: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub protected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeEntry {
    pub path: String,
    #[serde(rename = "type")]
    pub entry_type: String, // "blob" | "tree"
    #[serde(default, deserialize_with = "de_null_default")]
    pub size: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    pub sha: String,
}

#[derive(Debug, Deserialize)]
struct GiteaContentResp {
    name: String,
    path: String,
    sha: String,
    #[serde(default, deserialize_with = "de_null_default")]
    size: u64,
    html_url: Option<String>,
    content: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileContent {
    pub name: String,
    pub path: String,
    pub sha: String,
    pub size: u64,
    pub html_url: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommitFileResult {
    pub file_sha: String,
    pub commit_sha: String,
    pub html_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrBranchRef {
    #[serde(default, deserialize_with = "de_null_default")]
    pub label: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub sha: String,
}

#[derive(Debug, Deserialize)]
struct RawPullRequest {
    id: u64,
    number: u64,
    title: String,
    #[serde(default, deserialize_with = "de_null_default")]
    body: String,
    state: String,
    #[serde(default, deserialize_with = "de_null_default")]
    draft: bool,
    #[serde(default)]
    merged: Option<bool>,
    #[serde(default)]
    merged_at: Option<String>,
    #[serde(default)]
    mergeable: Option<bool>,
    #[serde(default, deserialize_with = "de_null_default")]
    comments: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    html_url: String,
    #[serde(default, deserialize_with = "de_null_default")]
    created_at: String,
    #[serde(default, deserialize_with = "de_null_default")]
    updated_at: String,
    user: GiteaUser,
    head: PrBranchRef,
    base: PrBranchRef,
}

impl RawPullRequest {
    fn into_pr(self, client: &GiteaClient) -> GiteaPullRequest {
        let merged = self.merged.unwrap_or_else(|| self.merged_at.is_some());
        let mergeable = self.mergeable.unwrap_or(self.state == "open");
        GiteaPullRequest {
            id: self.id,
            number: self.number,
            title: self.title,
            body: self.body,
            state: self.state,
            draft: self.draft,
            merged,
            mergeable,
            comments: self.comments,
            html_url: client.rewrite_html_url(&self.html_url),
            created_at: self.created_at,
            updated_at: self.updated_at,
            user: self.user,
            head: self.head,
            base: self.base,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaPullRequest {
    pub id: u64,
    pub number: u64,
    pub title: String,
    #[serde(default)]
    pub body: String,
    pub state: String,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub merged: bool,
    #[serde(default)]
    pub mergeable: bool,
    #[serde(default)]
    pub comments: u64,
    #[serde(default)]
    pub html_url: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    pub user: GiteaUser,
    pub head: PrBranchRef,
    pub base: PrBranchRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaPullFile {
    pub filename: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub previous_filename: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub status: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub additions: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    pub deletions: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    pub changes: u64,
}

#[derive(Debug, Deserialize)]
struct RawCommitPerson {
    #[serde(default, deserialize_with = "de_null_default")]
    date: String,
}

#[derive(Debug, Deserialize)]
struct RawCommitMeta {
    #[serde(default, deserialize_with = "de_null_default")]
    message: String,
    #[serde(default)]
    committer: Option<RawCommitPerson>,
    #[serde(default)]
    author: Option<RawCommitPerson>,
}

#[derive(Debug, Deserialize)]
struct RawPullCommit {
    sha: String,
    #[serde(default, deserialize_with = "de_null_default")]
    created: String,
    commit: RawCommitMeta,
    #[serde(default)]
    author: Option<GiteaUser>,
}

impl RawPullCommit {
    fn into_commit(self) -> GiteaPullCommit {
        let created = if !self.created.is_empty() {
            self.created
        } else {
            self.commit
                .committer
                .map(|c| c.date)
                .filter(|d| !d.is_empty())
                .or_else(|| self.commit.author.map(|a| a.date).filter(|d| !d.is_empty()))
                .unwrap_or_default()
        };
        GiteaPullCommit {
            sha: self.sha,
            created,
            commit: GiteaCommitMeta {
                message: self.commit.message,
            },
            author: self.author,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaCommitMeta {
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaPullCommit {
    pub sha: String,
    #[serde(default)]
    pub created: String,
    pub commit: GiteaCommitMeta,
    pub author: Option<GiteaUser>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaPullReview {
    pub id: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    pub body: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub state: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub commit_id: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub submitted_at: String,
    pub user: Option<GiteaUser>,
}

#[derive(Debug, Deserialize)]
struct RawReviewComment {
    id: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    body: String,
    #[serde(default, deserialize_with = "de_null_default")]
    path: String,
    #[serde(default)]
    line: Option<i64>,
    #[serde(default)]
    original_line: Option<i64>,
    #[serde(default)]
    position: Option<i64>,
    #[serde(default)]
    original_position: Option<i64>,
    #[serde(default, deserialize_with = "de_null_default")]
    commit_id: String,
    #[serde(default, deserialize_with = "de_null_default")]
    diff_hunk: String,
    html_url: Option<String>,
    #[serde(default, deserialize_with = "de_null_default")]
    created_at: String,
    #[serde(default, deserialize_with = "de_null_default")]
    updated_at: String,
    user: Option<GiteaUser>,
    resolver: Option<GiteaUser>,
}

impl RawReviewComment {
    fn into_comment(self, client: &GiteaClient) -> GiteaReviewComment {
        GiteaReviewComment {
            id: self.id,
            body: self.body,
            path: self.path,
            position: self.line.or(self.position).unwrap_or(0),
            original_position: self.original_line.or(self.original_position).unwrap_or(0),
            commit_id: self.commit_id,
            diff_hunk: self.diff_hunk,
            html_url: self.html_url.map(|u| client.rewrite_html_url(&u)),
            created_at: self.created_at,
            updated_at: self.updated_at,
            user: self.user,
            resolver: self.resolver,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaReviewComment {
    pub id: u64,
    pub body: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub position: i64,
    #[serde(default)]
    pub original_position: i64,
    #[serde(default)]
    pub commit_id: String,
    #[serde(default)]
    pub diff_hunk: String,
    pub html_url: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    pub user: Option<GiteaUser>,
    pub resolver: Option<GiteaUser>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CreateReviewCommentInput {
    pub path: String,
    pub body: String,
    pub new_position: i64,
    pub old_position: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaLabel {
    pub id: u64,
    pub name: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub color: String,
}

#[derive(Debug, Deserialize)]
struct RawIssue {
    id: u64,
    number: u64,
    title: String,
    #[serde(default, deserialize_with = "de_null_default")]
    body: String,
    state: String,
    #[serde(default, deserialize_with = "de_null_default")]
    comments: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    html_url: String,
    #[serde(default, deserialize_with = "de_null_default")]
    created_at: String,
    #[serde(default, deserialize_with = "de_null_default")]
    updated_at: String,
    #[serde(default, deserialize_with = "de_null_default")]
    labels: Vec<GiteaLabel>,
    user: GiteaUser,
    #[serde(default)]
    pull_request: Option<Value>,
}

impl RawIssue {
    fn into_issue(self, client: &GiteaClient) -> GiteaIssue {
        GiteaIssue {
            id: self.id,
            number: self.number,
            title: self.title,
            body: self.body,
            state: self.state,
            comments: self.comments,
            html_url: client.rewrite_html_url(&self.html_url),
            created_at: self.created_at,
            updated_at: self.updated_at,
            labels: self.labels,
            user: self.user,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaIssue {
    pub id: u64,
    pub number: u64,
    pub title: String,
    #[serde(default)]
    pub body: String,
    pub state: String,
    #[serde(default)]
    pub comments: u64,
    #[serde(default)]
    pub html_url: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub labels: Vec<GiteaLabel>,
    pub user: GiteaUser,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaIssueComment {
    pub id: u64,
    #[serde(default, deserialize_with = "de_null_default")]
    pub body: String,
    pub html_url: Option<String>,
    #[serde(default, deserialize_with = "de_null_default")]
    pub created_at: String,
    #[serde(default, deserialize_with = "de_null_default")]
    pub updated_at: String,
    pub user: GiteaUser,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_provider_and_normalizes_urls() {
        assert_eq!(
            ForgeProvider::detect_from_url("https://github.com"),
            ForgeProvider::GitHub
        );
        assert_eq!(
            ForgeProvider::detect_from_url("https://api.github.com/"),
            ForgeProvider::GitHub
        );
        assert_eq!(
            ForgeProvider::detect_from_url("https://git.example.com"),
            ForgeProvider::Gitea
        );

        let gh = GiteaClient::new("https://github.com/", "ghp_test", None).unwrap();
        assert_eq!(gh.provider(), ForgeProvider::GitHub);
        assert_eq!(gh.api_base, "https://api.github.com");

        let ghe = GiteaClient::new_with_provider(
            "https://github.corp.example.com",
            "ghp_test",
            None,
            ForgeProvider::GitHub,
        )
        .unwrap();
        assert_eq!(ghe.api_base, "https://github.corp.example.com/api/v3");

        let gt = GiteaClient::new("http://127.0.0.1:3000/api/v1/", "tok", None).unwrap();
        assert_eq!(gt.provider(), ForgeProvider::Gitea);
        assert_eq!(gt.api_base, "http://127.0.0.1:3000/api/v1");
    }

    #[test]
    fn parses_github_nullable_fields_cleanly() {
        let user: GiteaUser = serde_json::from_str(
            r#"{"id":1,"login":"octocat","name":null,"avatar_url":null}"#,
        )
        .unwrap();
        assert_eq!(user.login, "octocat");
        assert_eq!(user.full_name, "");

        let repo: GiteaRepo = serde_json::from_str(
            r#"{"id":42,"name":"docs","full_name":"octocat/docs","description":null,"private":true,"default_branch":"main","html_url":"https://github.com/octocat/docs","updated_at":"2026-12-31T00:00:00Z","owner":{"id":1,"login":"octocat","name":"The Octocat","avatar_url":""}}"#,
        )
        .unwrap();
        assert_eq!(repo.description, "");
        assert_eq!(repo.owner.full_name, "The Octocat");

        let raw_pr: RawPullRequest = serde_json::from_str(
            r#"{"id":10,"number":7,"title":"Fix typo","body":null,"state":"closed","draft":false,"merged_at":"2026-12-30T01:00:00Z","mergeable":null,"html_url":"https://github.com/octocat/docs/pull/7","created_at":"2026-12-30T00:00:00Z","updated_at":"2026-12-30T01:00:00Z","user":{"id":1,"login":"octocat"},"head":{"label":"octocat:feat","ref":"feat","sha":"abc"},"base":{"label":"octocat:main","ref":"main","sha":"def"}}"#,
        )
        .unwrap();
        let gh = GiteaClient::new("https://github.com", "ghp_test", None).unwrap();
        let pr = raw_pr.into_pr(&gh);
        assert!(pr.merged);
        assert_eq!(pr.body, "");

        let raw_commit: RawPullCommit = serde_json::from_str(
            r#"{"sha":"abc123","commit":{"message":"docs: tweak","committer":{"date":"2026-12-30T12:00:00Z"}},"author":null}"#,
        )
        .unwrap();
        let c = raw_commit.into_commit();
        assert_eq!(c.created, "2026-12-30T12:00:00Z");
    }

    #[tokio::test]
    async fn github_client_end_to_end_against_mock_server() {
        use axum::extract::{Path as AxPath, Query as AxQuery, State as AxState};
        use axum::http::{HeaderMap as AxHeaders, StatusCode as AxStatus};
        use axum::routing::{delete, get, post, put};
        use axum::{Json, Router};
        use std::sync::{Arc, Mutex};

        #[derive(Default)]
        struct MockState {
            created_ref: Mutex<Option<Value>>,
            put_content: Mutex<Option<Value>>,
            created_pr: Mutex<Option<Value>>,
            created_review: Mutex<Option<Value>>,
            merged_pr: Mutex<Option<Value>>,
            deleted_ref: Mutex<Option<String>>,
            created_label: Mutex<Option<Value>>,
            created_issue: Mutex<Option<Value>>,
        }

        let state = Arc::new(MockState::default());

        let app = Router::new()
            .route(
                "/api/v3/user",
                get(|headers: AxHeaders| async move {
                    assert_eq!(
                        headers.get("authorization").unwrap().to_str().unwrap(),
                        "Bearer ghp_mock"
                    );
                    assert_eq!(
                        headers.get("x-github-api-version").unwrap().to_str().unwrap(),
                        GITHUB_API_VERSION
                    );
                    Json(json!({
                        "id": 7,
                        "login": "octocat",
                        "name": null,
                        "avatar_url": "https://avatars.githubusercontent.com/u/7"
                    }))
                }),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/contents/{*path}",
                get(|headers: AxHeaders, AxPath((_o, _r, p)): AxPath<(String, String, String)>| async move {
                    let accept = headers
                        .get("accept")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if accept.contains("github.raw") {
                        if p == "figures/huge.png" {
                            return (
                                AxStatus::FORBIDDEN,
                                Json(json!({"message": "too_large"})),
                            )
                                .into_response();
                        }
                        return (AxStatus::OK, b"PNGDATA".to_vec()).into_response();
                    }
                    if p == "big.tex" {
                        return Json(json!({
                            "name": "big.tex",
                            "path": "big.tex",
                            "sha": "blobsha123",
                            "size": 2000000,
                            "html_url": "https://github.com/o/r/blob/main/big.tex",
                            "content": ""
                        }))
                        .into_response();
                    }
                    Json(json!({
                        "name": "doc.md",
                        "path": p,
                        "sha": "filesha1",
                        "size": 5,
                        "html_url": "https://github.com/o/r/blob/main/doc.md",
                        "content": BASE64.encode(b"hello")
                    }))
                    .into_response()
                })
                .put(
                    |AxState(st): AxState<Arc<MockState>>, Json(body): Json<Value>| async move {
                        *st.put_content.lock().unwrap() = Some(body);
                        Json(json!({
                            "content": { "sha": "newfilesha" },
                            "commit": { "sha": "newcommitsha", "html_url": "https://github.com/o/r/commit/newcommitsha" }
                        }))
                    },
                ),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/git/trees/{ref_name}",
                get(|| async move {
                    Json(json!({
                        "tree": [
                            { "path": "figures/huge.png", "type": "blob", "sha": "hugesha999", "size": 2500000 }
                        ]
                    }))
                }),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/git/blobs/{sha}",
                get(|AxPath((_o, _r, sha)): AxPath<(String, String, String)>| async move {
                    let payload = if sha == "hugesha999" {
                        BASE64.encode(b"HUGE_PNG_BYTES")
                    } else {
                        BASE64.encode(b"BIG_TEX_CONTENT")
                    };
                    Json(json!({ "content": payload, "encoding": "base64" }))
                }),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/git/ref/heads/{*branch}",
                get(|| async move {
                    Json(json!({ "ref": "refs/heads/main", "object": { "sha": "baseheadsha" } }))
                }),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/git/refs",
                post(
                    |AxState(st): AxState<Arc<MockState>>, Json(body): Json<Value>| async move {
                        *st.created_ref.lock().unwrap() = Some(body);
                        (AxStatus::CREATED, Json(json!({ "ref": "refs/heads/markpr/test" })))
                    },
                ),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/git/refs/heads/{*branch}",
                delete(
                    |AxState(st): AxState<Arc<MockState>>, AxPath((_o, _r, br)): AxPath<(String, String, String)>| async move {
                        *st.deleted_ref.lock().unwrap() = Some(br);
                        AxStatus::NO_CONTENT
                    },
                ),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/pulls",
                post(
                    |AxState(st): AxState<Arc<MockState>>, Json(body): Json<Value>| async move {
                        *st.created_pr.lock().unwrap() = Some(body);
                        Json(json!({
                            "id": 100,
                            "number": 12,
                            "title": "docs: edit",
                            "body": null,
                            "state": "open",
                            "draft": true,
                            "html_url": "https://github.com/o/r/pull/12",
                            "user": { "id": 7, "login": "octocat" },
                            "head": { "label": "o:markpr/test", "ref": "markpr/test", "sha": "newcommitsha" },
                            "base": { "label": "o:main", "ref": "main", "sha": "baseheadsha" }
                        }))
                    },
                ),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/pulls/{index}",
                get(|| async move {
                    Json(json!({
                        "id": 100,
                        "number": 12,
                        "title": "docs: edit",
                        "body": "desc",
                        "state": "open",
                        "draft": false,
                        "html_url": "https://github.com/o/r/pull/12",
                        "user": { "id": 7, "login": "octocat" },
                        "head": { "label": "o:markpr/test", "ref": "markpr/test", "sha": "newcommitsha" },
                        "base": { "label": "o:main", "ref": "main", "sha": "baseheadsha" }
                    }))
                }),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/pulls/{index}/reviews",
                post(
                    |AxState(st): AxState<Arc<MockState>>, Json(body): Json<Value>| async move {
                        *st.created_review.lock().unwrap() = Some(body);
                        Json(json!({ "id": 55, "state": "APPROVED", "body": "LGTM" }))
                    },
                ),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/pulls/{index}/comments",
                get(|| async move {
                    Json(json!([
                        {
                            "id": 901,
                            "body": "Tighten wording",
                            "path": "doc.md",
                            "line": 14,
                            "original_line": 14,
                            "position": null,
                            "commit_id": "newcommitsha",
                            "html_url": "https://github.com/o/r/pull/12#discussion_r901",
                            "user": { "id": 7, "login": "octocat" }
                        }
                    ]))
                }),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/pulls/{index}/merge",
                put(
                    |AxState(st): AxState<Arc<MockState>>, Json(body): Json<Value>| async move {
                        *st.merged_pr.lock().unwrap() = Some(body);
                        Json(json!({ "merged": true }))
                    },
                ),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/issues",
                get(|AxQuery(_q): AxQuery<std::collections::HashMap<String, String>>| async move {
                    Json(json!([
                        {
                            "id": 1,
                            "number": 12,
                            "title": "PR disguised as issue",
                            "body": null,
                            "state": "open",
                            "pull_request": { "url": "https://api.github.com/repos/o/r/pulls/12" },
                            "user": { "id": 7, "login": "octocat" }
                        },
                        {
                            "id": 2,
                            "number": 15,
                            "title": "[Doc Review] doc.md",
                            "body": "Real issue",
                            "state": "open",
                            "user": { "id": 7, "login": "octocat" }
                        }
                    ]))
                })
                .post(
                    |AxState(st): AxState<Arc<MockState>>, Json(body): Json<Value>| async move {
                        *st.created_issue.lock().unwrap() = Some(body);
                        Json(json!({
                            "id": 3,
                            "number": 16,
                            "title": "[Doc Review] doc.md",
                            "body": "body",
                            "state": "open",
                            "user": { "id": 7, "login": "octocat" }
                        }))
                    },
                ),
            )
            .route(
                "/api/v3/repos/{owner}/{repo}/labels",
                get(|| async move { Json(json!([])) }).post(
                    |AxState(st): AxState<Arc<MockState>>, Json(body): Json<Value>| async move {
                        *st.created_label.lock().unwrap() = Some(body);
                        Json(json!({ "id": 77, "name": "markpr", "color": "4f46e5" }))
                    },
                ),
            )
            .with_state(state.clone());

        use axum::response::IntoResponse;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = GiteaClient::new_with_provider(
            &format!("http://{addr}"),
            "ghp_mock",
            None,
            ForgeProvider::GitHub,
        )
        .unwrap();

        // 1. User & version
        let user = client.current_user().await.unwrap();
        assert_eq!(user.login, "octocat");
        assert!(client.version().await.unwrap().contains("2022-11-28"));

        // 2. Large file & large raw asset fallback via Git Blob API
        let big = client.get_file("o", "r", "big.tex", Some("main")).await.unwrap();
        assert_eq!(big.content, "BIG_TEX_CONTENT");
        let (raw_small, ct_small) = client.get_raw_bytes("o", "r", "figures/a.png", Some("main")).await.unwrap();
        assert_eq!(raw_small, b"PNGDATA");
        assert_eq!(ct_small, "image/png");
        let (raw_huge, ct_huge) = client.get_raw_bytes("o", "r", "figures/huge.png", Some("main")).await.unwrap();
        assert_eq!(raw_huge, b"HUGE_PNG_BYTES");
        assert_eq!(ct_huge, "image/png");

        // 3. Commit to new branch (creates ref first, then PUT /contents without Gitea new_branch key)
        let commit = client
            .commit_file(
                "o",
                "r",
                "doc.md",
                "updated",
                "docs: edit",
                Some("filesha1"),
                "main",
                Some("markpr/test"),
            )
            .await
            .unwrap();
        assert_eq!(commit.commit_sha, "newcommitsha");
        assert_eq!(
            state.created_ref.lock().unwrap().as_ref().unwrap()["ref"],
            "refs/heads/markpr/test"
        );
        let put_body = state.put_content.lock().unwrap().clone().unwrap();
        assert_eq!(put_body["branch"], "markpr/test");
        assert!(put_body.get("new_branch").is_none());

        // 4. Create native draft PR
        let pr = client
            .create_pull("o", "r", "docs: edit", "body", "markpr/test", "main", true)
            .await
            .unwrap();
        assert_eq!(pr.number, 12);
        assert!(pr.draft);
        assert_eq!(state.created_pr.lock().unwrap().as_ref().unwrap()["draft"], true);

        // 5. Submit review (APPROVED -> APPROVE, new_position -> line + side: RIGHT)
        let _ = client
            .create_pull_review(
                "o",
                "r",
                12,
                "APPROVED",
                "LGTM",
                Some("newcommitsha"),
                vec![CreateReviewCommentInput {
                    path: "doc.md".into(),
                    body: "Nice".into(),
                    new_position: 14,
                    old_position: 0,
                }],
            )
            .await
            .unwrap();
        let rev_body = state.created_review.lock().unwrap().clone().unwrap();
        assert_eq!(rev_body["event"], "APPROVE");
        assert_eq!(rev_body["comments"][0]["line"], 14);
        assert_eq!(rev_body["comments"][0]["side"], "RIGHT");

        // 6. Fetch PR review comments via single /pulls/{index}/comments endpoint
        let comments = client.list_all_pull_review_comments("o", "r", 12, &[]).await;
        assert_eq!(comments.len(), 1);
        assert_eq!(comments[0].position, 14);

        // 7. Merge PR via PUT + delete same-repo head branch
        client
            .merge_pull("o", "r", 12, "squash", Some("Merge docs"), true)
            .await
            .unwrap();
        assert_eq!(
            state.merged_pr.lock().unwrap().as_ref().unwrap()["merge_method"],
            "squash"
        );
        assert_eq!(
            state.deleted_ref.lock().unwrap().as_deref(),
            Some("markpr/test")
        );

        // 8. List issues filters out PRs, ensure_markpr_label strips '#', create_issue sends label names
        let issues = client.list_issues("o", "r", "open").await.unwrap();
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].number, 15);
        let lbl = client.ensure_markpr_label("o", "r").await.unwrap();
        assert_eq!(
            state.created_label.lock().unwrap().as_ref().unwrap()["color"],
            "4f46e5"
        );
        let _ = client
            .create_issue("o", "r", "[Doc Review] doc.md", "body", vec![lbl])
            .await
            .unwrap();
        assert_eq!(
            state.created_issue.lock().unwrap().as_ref().unwrap()["labels"],
            json!(["markpr"])
        );

        server.abort();
    }
}
