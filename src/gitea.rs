use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, USER_AGENT};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{AppError, Result};

#[derive(Clone)]
pub struct GiteaClient {
    http: reqwest::Client,
    base_url: String,
    public_url: Option<String>,
}

impl GiteaClient {
    pub fn new(base_url: &str, token: &str, public_url: Option<String>) -> Result<Self> {
        let base_url = base_url.trim().trim_end_matches('/').to_string();
        if base_url.is_empty()
            || (!base_url.starts_with("http://") && !base_url.starts_with("https://"))
        {
            return Err(AppError::BadRequest(
                "Invalid Gitea URL (must start with http:// or https://)".into(),
            ));
        }
        let token = token.trim();
        if token.is_empty() {
            return Err(AppError::Unauthorized("Missing Gitea API token".into()));
        }

        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        headers.insert(USER_AGENT, HeaderValue::from_static("markpr/0.1.0"));
        let auth_val = HeaderValue::from_str(&format!("token {token}"))
            .map_err(|_| AppError::BadRequest("Invalid token characters".into()))?;
        headers.insert(AUTHORIZATION, auth_val);

        let http = reqwest::Client::builder()
            .default_headers(headers)
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

        Ok(Self {
            http,
            base_url,
            public_url: public_url.map(|u| u.trim_end_matches('/').to_string()),
        })
    }

    pub fn rewrite_html_url(&self, url: &str) -> String {
        if let Some(ref pub_url) = self.public_url {
            if let Some(rest) = url.strip_prefix(&self.base_url) {
                return format!("{pub_url}{rest}");
            }
        }
        url.to_string()
    }

    fn api_url(&self, path: &str) -> String {
        format!("{}/api/v1{}", self.base_url, path)
    }

    async fn request_json<T: for<'de> Deserialize<'de>>(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<T> {
        let url = self.api_url(path);
        let mut req = self.http.request(method, &url);
        if let Some(b) = body {
            req = req.json(b);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| AppError::Upstream(502, format!("Cannot reach Gitea at {}: {e}", self.base_url)))?;
        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| AppError::Internal(format!("Failed to read Gitea response: {e}")))?;
        if !status.is_success() {
            let msg = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(|s| s.to_string()))
                .unwrap_or_else(|| {
                    if text.trim().is_empty() {
                        status.to_string()
                    } else {
                        text.chars().take(240).collect()
                    }
                });
            if status.as_u16() == 401 {
                return Err(AppError::Unauthorized(format!("Gitea auth failed: {msg}")));
            }
            if status.as_u16() == 404 {
                return Err(AppError::NotFound(format!("Not found in Gitea: {msg}")));
            }
            return Err(AppError::Upstream(status.as_u16(), msg));
        }

        serde_json::from_str(&text).map_err(|e| {
            AppError::Internal(format!(
                "Failed to parse Gitea JSON from {path}: {e} (body prefix: {})",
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
        let mut req = self.http.request(method, &url);
        if let Some(b) = body {
            req = req.json(b);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| AppError::Upstream(502, format!("Cannot reach Gitea: {e}")))?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            let msg = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(|s| s.to_string()))
                .unwrap_or(text);
            return Err(AppError::Upstream(status.as_u16(), msg));
        }
        Ok(())
    }

    pub async fn version(&self) -> Result<String> {
        #[derive(Deserialize)]
        struct V {
            version: String,
        }
        let v: V = self.request_json(Method::GET, "/version", None).await?;
        Ok(v.version)
    }

    pub async fn current_user(&self) -> Result<GiteaUser> {
        self.request_json(Method::GET, "/user", None).await
    }

    pub async fn list_repos(&self) -> Result<Vec<GiteaRepo>> {
        let mut repos: Vec<GiteaRepo> = self
            .request_json(Method::GET, "/user/repos?limit=100&page=1", None)
            .await?;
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
        self.request_json(
            Method::GET,
            &format!(
                "/repos/{}/{}/branches?limit=100",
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
        let resp: TreeResp = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/git/trees/{}?recursive=1",
                    encode_seg(owner),
                    encode_seg(repo),
                    encode_seg(git_ref)
                ),
                None,
            )
            .await?;
        Ok(resp.tree)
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
        let bytes = BASE64
            .decode(&b64_clean)
            .map_err(|e| AppError::Internal(format!("Invalid base64 content from Gitea: {e}")))?;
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
            .unwrap_or_else(|| {
                mime_guess::from_path(path)
                    .first_or_octet_stream()
                    .to_string()
            });
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| AppError::Internal(format!("Failed reading asset bytes: {e}")))?
            .to_vec();
        Ok((bytes, content_type))
    }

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

        // Gitea PUT updates if sha is set, or creates if sha is empty; POST creates a new file
        let method = if sha.filter(|s| !s.is_empty()).is_some() {
            Method::PUT
        } else {
            Method::POST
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
        let mut pulls: Vec<GiteaPullRequest> = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/pulls?state={}&limit=50",
                    encode_seg(owner),
                    encode_seg(repo),
                    urlencoding::encode(state)
                ),
                None,
            )
            .await?;
        for pr in &mut pulls {
            pr.html_url = self.rewrite_html_url(&pr.html_url);
        }
        Ok(pulls)
    }

    pub async fn get_pull(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
    ) -> Result<GiteaPullRequest> {
        let mut pr: GiteaPullRequest = self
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
        pr.html_url = self.rewrite_html_url(&pr.html_url);
        Ok(pr)
    }

    pub async fn create_pull(
        &self,
        owner: &str,
        repo: &str,
        title: &str,
        body: &str,
        head: &str,
        base: &str,
    ) -> Result<GiteaPullRequest> {
        let payload = json!({
            "title": title,
            "body": body,
            "head": head,
            "base": base,
        });
        let mut pr: GiteaPullRequest = self
            .request_json(
                Method::POST,
                &format!("/repos/{}/{}/pulls", encode_seg(owner), encode_seg(repo)),
                Some(&payload),
            )
            .await?;
        pr.html_url = self.rewrite_html_url(&pr.html_url);
        Ok(pr)
    }

    pub async fn list_pull_files(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
    ) -> Result<Vec<GiteaPullFile>> {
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

    pub async fn list_pull_commits(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
    ) -> Result<Vec<GiteaPullCommit>> {
        self.request_json(
            Method::GET,
            &format!(
                "/repos/{}/{}/pulls/{index}/commits?limit=100",
                encode_seg(owner),
                encode_seg(repo)
            ),
            None,
        )
        .await
    }

    pub async fn list_pull_reviews(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
    ) -> Result<Vec<GiteaPullReview>> {
        self.request_json(
            Method::GET,
            &format!(
                "/repos/{}/{}/pulls/{index}/reviews",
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
        let mut comments: Vec<GiteaReviewComment> = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/pulls/{index}/reviews/{review_id}/comments",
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
        let mut payload = json!({
            "event": event,
            "body": body,
            "comments": comments,
        });
        if let Some(sha) = commit_id.filter(|s| !s.is_empty()) {
            payload["commit_id"] = json!(sha);
        }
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

    pub async fn list_issues(
        &self,
        owner: &str,
        repo: &str,
        state: &str,
    ) -> Result<Vec<GiteaIssue>> {
        let mut issues: Vec<GiteaIssue> = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/issues?type=issues&state={}&limit=100",
                    encode_seg(owner),
                    encode_seg(repo),
                    urlencoding::encode(state)
                ),
                None,
            )
            .await?;
        for i in &mut issues {
            i.html_url = self.rewrite_html_url(&i.html_url);
        }
        Ok(issues)
    }

    pub async fn create_issue(
        &self,
        owner: &str,
        repo: &str,
        title: &str,
        body: &str,
        labels: Vec<u64>,
    ) -> Result<GiteaIssue> {
        let mut payload = json!({
            "title": title,
            "body": body,
        });
        if !labels.is_empty() {
            payload["labels"] = json!(labels);
        }
        let mut issue: GiteaIssue = self
            .request_json(
                Method::POST,
                &format!("/repos/{}/{}/issues", encode_seg(owner), encode_seg(repo)),
                Some(&payload),
            )
            .await?;
        issue.html_url = self.rewrite_html_url(&issue.html_url);
        Ok(issue)
    }

    pub async fn update_issue_state(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
        state: &str,
    ) -> Result<GiteaIssue> {
        let payload = json!({ "state": state });
        let mut issue: GiteaIssue = self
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
        issue.html_url = self.rewrite_html_url(&issue.html_url);
        Ok(issue)
    }

    pub async fn list_issue_comments(
        &self,
        owner: &str,
        repo: &str,
        index: u64,
    ) -> Result<Vec<GiteaIssueComment>> {
        let mut comments: Vec<GiteaIssueComment> = self
            .request_json(
                Method::GET,
                &format!(
                    "/repos/{}/{}/issues/{index}/comments",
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

    pub async fn ensure_markpr_label(&self, owner: &str, repo: &str) -> Option<u64> {
        #[derive(Deserialize)]
        struct Label {
            id: u64,
            name: String,
        }
        if let Ok(labels) = self
            .request_json::<Vec<Label>>(
                Method::GET,
                &format!(
                    "/repos/{}/{}/labels?limit=100",
                    encode_seg(owner),
                    encode_seg(repo)
                ),
                None,
            )
            .await
        {
            if let Some(found) = labels.into_iter().find(|l| l.name == "markpr") {
                return Some(found.id);
            }
        }
        let payload = json!({
            "name": "markpr",
            "color": "#4f46e5",
            "description": "Document review annotations created via MarkPR",
        });
        self.request_json::<Label>(
            Method::POST,
            &format!("/repos/{}/{}/labels", encode_seg(owner), encode_seg(repo)),
            Some(&payload),
        )
        .await
        .ok()
        .map(|l| l.id)
    }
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
    #[serde(default)]
    pub full_name: String,
    #[serde(default)]
    pub avatar_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaRepo {
    pub id: u64,
    pub name: String,
    pub full_name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub private: bool,
    #[serde(default = "default_branch")]
    pub default_branch: String,
    #[serde(default)]
    pub html_url: String,
    #[serde(default)]
    pub updated_at: String,
    pub owner: GiteaUser,
}

fn default_branch() -> String {
    "main".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiteaBranch {
    pub name: String,
    #[serde(default)]
    pub protected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeEntry {
    pub path: String,
    #[serde(rename = "type")]
    pub entry_type: String, // "blob" | "tree"
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub sha: String,
}

#[derive(Debug, Deserialize)]
struct GiteaContentResp {
    name: String,
    path: String,
    sha: String,
    #[serde(default)]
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
    pub label: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub sha: String,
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
    #[serde(default)]
    pub previous_filename: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub additions: u64,
    #[serde(default)]
    pub deletions: u64,
    #[serde(default)]
    pub changes: u64,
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
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub commit_id: String,
    #[serde(default)]
    pub submitted_at: String,
    pub user: Option<GiteaUser>,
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
    #[serde(default)]
    pub color: String,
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
    pub body: String,
    pub html_url: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    pub user: GiteaUser,
}
