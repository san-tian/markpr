use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::anchor::{
    encode_annotated_body, encode_batch_body, parse_annotated_body, parse_batch_body,
    reanchor_lines, AnnotationAnchor, BatchAnnotationItem,
};
use crate::assets::serve_static;
use crate::config::AppConfig;
use crate::diff::{
    augment_diff_with_changed_figures, compute_diff_with_options, compute_source_only_diff,
    ChangedAssetContext, DiffResult,
};
use crate::error::{AppError, Result};
use crate::gitea::{extract_url_host, CreateReviewCommentInput, ForgeProvider, GiteaClient};
use crate::html::{
    decode_preview_ref, extract_html_toc, infer_preview_content_type, is_html_path,
    should_sandbox_preview,
};
use crate::latex::{
    compile_repo_latex, extract_latex_toc, find_latex_compiler, is_latex_path, read_cached_pdf,
};
use crate::markdown::{render_markdown_with_base, ImageBase, RenderedMarkdown};

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<AppConfig>,
}

pub fn build_router(config: AppConfig) -> Router {
    let state = AppState {
        config: Arc::new(config),
    };

    let api = Router::new()
        .route("/health", get(health))
        .route("/config", get(public_config))
        .route("/me", get(me))
        .route("/repos", get(list_repos))
        .route("/repos/{owner}/{repo}", get(get_repo))
        .route("/render", post(render_preview))
        .route("/diff", post(diff_raw))
        .route("/repos/{owner}/{repo}/branches", get(list_branches))
        .route("/repos/{owner}/{repo}/tree", get(get_tree))
        .route("/repos/{owner}/{repo}/file", get(get_file))
        .route("/repos/{owner}/{repo}/raw/{*path}", get(get_raw_file))
        .route(
            "/repos/{owner}/{repo}/preview/{git_ref}/{*path}",
            get(get_preview_file),
        )
        .route(
            "/repos/{owner}/{repo}/latex/compile",
            post(compile_latex),
        )
        .route("/latex/pdf/{pdf_id}", get(get_latex_pdf))
        .route("/repos/{owner}/{repo}/save", post(save_file))
        .route("/repos/{owner}/{repo}/pulls", get(list_pulls))
        .route("/repos/{owner}/{repo}/pulls/{index}", get(get_pull_detail))
        .route(
            "/repos/{owner}/{repo}/pulls/{index}/diff",
            get(get_pull_file_diff),
        )
        .route(
            "/repos/{owner}/{repo}/pulls/{index}/annotate",
            post(annotate_pull),
        )
        .route(
            "/repos/{owner}/{repo}/pulls/{index}/batch",
            post(annotate_pull_batch),
        )
        .route(
            "/repos/{owner}/{repo}/pulls/{index}/review",
            post(submit_review),
        )
        .route(
            "/repos/{owner}/{repo}/pulls/{index}/merge",
            post(merge_pull),
        )
        .route("/repos/{owner}/{repo}/issues", get(list_issues))
        .route(
            "/repos/{owner}/{repo}/issues/annotate",
            post(annotate_issue),
        )
        .route(
            "/repos/{owner}/{repo}/issues/batch",
            post(annotate_issue_batch),
        )
        .route(
            "/repos/{owner}/{repo}/issues/{index}/comments",
            get(list_issue_comments).post(post_issue_comment),
        )
        .route(
            "/repos/{owner}/{repo}/issues/{index}",
            patch(update_issue_state),
        )
        .route("/repos/{owner}/{repo}/annotations", get(get_annotations));

    Router::new()
        .nest("/api", api)
        .fallback(serve_static)
        .with_state(state)
}

fn parse_cookie<'a>(headers: &'a HeaderMap, key: &str) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    for part in raw.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim() == key {
                return urlencoding::decode(v.trim()).ok().map(|s| s.into_owned());
            }
        }
    }
    None
}

fn client_from_headers(state: &AppState, headers: &HeaderMap) -> Result<GiteaClient> {
    let header_provider = headers
        .get("x-markpr-provider")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let cookie_provider = parse_cookie(headers, "markpr_provider").filter(|s| !s.is_empty());

    let header_url = headers
        .get("x-gitea-url")
        .or_else(|| headers.get("x-markpr-url"))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let cookie_url = parse_cookie(headers, "markpr_url").filter(|s| !s.is_empty());

    let explicit_provider = ForgeProvider::from_str_opt(
        header_provider
            .as_deref()
            .or_else(|| if header_url.is_none() { cookie_provider.as_deref() } else { None }),
    );

    let url = if state.config.allow_custom_url {
        header_url
            .clone()
            .or_else(|| {
                if explicit_provider == Some(ForgeProvider::GitHub) {
                    Some("https://github.com".to_string())
                } else {
                    None
                }
            })
            .or_else(|| cookie_url.clone())
            .or_else(|| state.config.default_gitea_url.clone())
            .ok_or_else(|| AppError::BadRequest("Missing Gitea or GitHub URL".into()))?
    } else {
        state
            .config
            .default_gitea_url
            .clone()
            .ok_or_else(|| AppError::Internal("Server default Gitea URL not configured".into()))?
    };

    let provider = explicit_provider.unwrap_or_else(|| ForgeProvider::detect_from_url(&url));

    // If user typed the public Gitea URL and server has an internal default URL, translate transparently
    let effective_url = if provider == ForgeProvider::Gitea {
        match (&state.config.public_gitea_url, &state.config.default_gitea_url) {
            (Some(pub_u), Some(int_u))
                if url.trim_end_matches('/') == pub_u.trim_end_matches('/') =>
            {
                int_u.clone()
            }
            _ => url.clone(),
        }
    } else {
        url.clone()
    };

    let header_token = headers
        .get("x-gitea-token")
        .or_else(|| headers.get("x-markpr-token"))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // Only reuse markpr_token cookie when no conflicting URL was explicitly supplied in headers
    let allow_cookie_token = match (&header_url, &cookie_url) {
        (None, _) => true,
        (Some(hu), Some(cu)) => hu.trim_end_matches('/') == cu.trim_end_matches('/'),
        (Some(_), None) => false,
    };
    let cookie_token = if allow_cookie_token {
        parse_cookie(headers, "markpr_token").filter(|s| !s.is_empty())
    } else {
        None
    };

    // Never leak server default tokens across unrelated hosts or providers
    let matches_default_gitea = provider == ForgeProvider::Gitea
        && state
            .config
            .default_gitea_url
            .as_deref()
            .map(|d| effective_url.trim_end_matches('/') == d.trim_end_matches('/'))
            .unwrap_or(false);
    let matches_github_com = provider == ForgeProvider::GitHub
        && matches!(
            extract_url_host(&effective_url).as_str(),
            "github.com" | "www.github.com" | "api.github.com"
        );

    let fallback_token = if matches_default_gitea {
        state.config.default_token.clone()
    } else if matches_github_com {
        state.config.default_github_token.clone()
    } else {
        None
    };

    let token = header_token
        .or(cookie_token)
        .or(fallback_token)
        .ok_or_else(|| {
            AppError::Unauthorized(format!(
                "Please provide a {} Personal Access Token",
                provider.display_name()
            ))
        })?;

    let public_url = if provider == ForgeProvider::Gitea {
        state.config.public_gitea_url.clone()
    } else {
        None
    };

    GiteaClient::new_with_provider(&effective_url, &token, public_url, provider)
}

async fn health() -> Json<Value> {
    Json(json!({ "status": "ok", "service": "markpr", "version": env!("CARGO_PKG_VERSION") }))
}

async fn public_config(State(state): State<AppState>) -> Json<Value> {
    let suggested_url = state
        .config
        .public_gitea_url
        .clone()
        .or_else(|| state.config.default_gitea_url.clone())
        .unwrap_or_default();
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "default_gitea_url": suggested_url,
        "allow_custom_url": state.config.allow_custom_url,
        "has_default_token": state.config.default_token.is_some(),
        "has_default_github_token": state.config.default_github_token.is_some(),
        "latex_available": find_latex_compiler(&state.config).is_some(),
    }))
}

async fn me(State(state): State<AppState>, headers: HeaderMap) -> Result<Response> {
    let client = client_from_headers(&state, &headers)?;
    let (user, version) = tokio::try_join!(client.current_user(), client.version())?;
    let provider_str = client.provider().as_str();
    let mut resp = Json(json!({
        "user": user,
        "provider": provider_str,
        "server_version": version,
        "gitea_version": version,
    }))
    .into_response();

    if let Ok(val) = format!(
        "markpr_provider={}; Path=/api; HttpOnly; SameSite=Lax",
        provider_str
    )
    .parse()
    {
        resp.headers_mut().append(header::SET_COOKIE, val);
    }

    // Persist session cookies scoped to /api so browser <img> asset requests authenticate cleanly
    if let Some(u) = headers
        .get("x-gitea-url")
        .or_else(|| headers.get("x-markpr-url"))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        if let Ok(val) = format!(
            "markpr_url={}; Path=/api; HttpOnly; SameSite=Lax",
            urlencoding::encode(u)
        )
        .parse()
        {
            resp.headers_mut().append(header::SET_COOKIE, val);
        }
    }
    if let Some(t) = headers
        .get("x-gitea-token")
        .or_else(|| headers.get("x-markpr-token"))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        if let Ok(val) = format!(
            "markpr_token={}; Path=/api; HttpOnly; SameSite=Lax",
            urlencoding::encode(t)
        )
        .parse()
        {
            resp.headers_mut().append(header::SET_COOKIE, val);
        }
    } else if let Ok(val) = "markpr_token=; Path=/api; Max-Age=0; HttpOnly; SameSite=Lax".parse() {
        // Clear any stale token cookie when switching to a connection backed by server default token
        resp.headers_mut().append(header::SET_COOKIE, val);
    }
    Ok(resp)
}

async fn list_repos(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let repos = client.list_repos().await?;
    Ok(Json(json!({ "repos": repos })))
}

async fn get_repo(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let info = client.get_repo(&owner, &repo).await?;
    Ok(Json(json!({ "repo": info })))
}

#[derive(Deserialize)]
struct RenderReq {
    content: String,
    owner: Option<String>,
    repo: Option<String>,
    path: Option<String>,
    #[serde(rename = "ref")]
    git_ref: Option<String>,
}

async fn render_preview(Json(req): Json<RenderReq>) -> Json<Value> {
    let base = match (req.owner, req.repo, req.path) {
        (Some(owner), Some(repo), Some(doc_path))
            if !owner.is_empty() && !repo.is_empty() && !doc_path.is_empty() =>
        {
            Some(ImageBase {
                owner,
                repo,
                doc_path,
                git_ref: req.git_ref,
            })
        }
        _ => None,
    };
    let rendered = render_markdown_with_base(&req.content, base.as_ref());
    Json(json!(rendered))
}

const HTML_PREVIEW_SANDBOX_CSP: &str =
    "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals";

fn build_asset_response(clean_path: &str, bytes: Vec<u8>, upstream_ct: String) -> Response {
    let content_type = infer_preview_content_type(clean_path, &upstream_ct);
    let mut resp = (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, content_type.clone()),
            (header::CACHE_CONTROL, "private, max-age=300".to_string()),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                "nosniff".to_string(),
            ),
        ],
        bytes,
    )
        .into_response();

    if should_sandbox_preview(clean_path, &content_type) {
        if let Ok(val) = HTML_PREVIEW_SANDBOX_CSP.parse() {
            resp.headers_mut()
                .insert(header::CONTENT_SECURITY_POLICY, val);
        }
    }
    resp
}

async fn get_raw_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo, path)): Path<(String, String, String)>,
    Query(q): Query<RefQuery>,
) -> Result<Response> {
    let client = client_from_headers(&state, &headers)?;
    let clean_path = path.trim_start_matches('/');
    let (bytes, content_type) = client
        .get_raw_bytes(&owner, &repo, clean_path, q.git_ref.as_deref())
        .await?;
    Ok(build_asset_response(clean_path, bytes, content_type))
}

async fn get_preview_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo, raw_ref, path)): Path<(String, String, String, String)>,
) -> Result<Response> {
    let client = client_from_headers(&state, &headers)?;
    let git_ref = decode_preview_ref(&raw_ref)?;
    let clean_path = path.trim_start_matches('/');
    let (bytes, content_type) = client
        .get_raw_bytes(&owner, &repo, clean_path, Some(&git_ref))
        .await?;
    Ok(build_asset_response(clean_path, bytes, content_type))
}

#[derive(Deserialize)]
struct DiffRawReq {
    old_content: String,
    new_content: String,
    #[serde(default)]
    path: Option<String>,
}

async fn diff_raw(Json(req): Json<DiffRawReq>) -> Json<DiffResult> {
    if req.path.as_deref().map(is_html_path).unwrap_or(false) {
        return Json(compute_source_only_diff(&req.old_content, &req.new_content));
    }
    let is_latex = req.path.as_deref().map(is_latex_path).unwrap_or(false);
    Json(compute_diff_with_options(
        &req.old_content,
        &req.new_content,
        None,
        is_latex,
    ))
}

async fn list_branches(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let branches = client.list_branches(&owner, &repo).await?;
    Ok(Json(json!({ "branches": branches })))
}

#[derive(Deserialize)]
struct RefQuery {
    #[serde(rename = "ref")]
    git_ref: Option<String>,
}

async fn get_tree(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
    Query(q): Query<RefQuery>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let branch = match q.git_ref.filter(|r| !r.is_empty()) {
        Some(r) => r,
        None => client.get_repo(&owner, &repo).await?.default_branch,
    };
    let mut entries = client.get_tree(&owner, &repo, &branch).await?;
    entries.sort_by(|a, b| {
        let a_dir = a.entry_type == "tree";
        let b_dir = b.entry_type == "tree";
        b_dir.cmp(&a_dir).then_with(|| a.path.cmp(&b.path))
    });
    Ok(Json(json!({ "ref": branch, "entries": entries })))
}

#[derive(Deserialize)]
struct FileQuery {
    path: String,
    #[serde(rename = "ref")]
    git_ref: Option<String>,
}

async fn get_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
    Query(q): Query<FileQuery>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let file = client
        .get_file(&owner, &repo, &q.path, q.git_ref.as_deref())
        .await?;
    let is_markdown = is_markdown_path(&file.path);
    let is_latex = is_latex_path(&file.path);
    let is_html = is_html_path(&file.path);
    let img_base = ImageBase {
        owner,
        repo,
        doc_path: file.path.clone(),
        git_ref: q.git_ref,
    };
    let rendered = if is_markdown {
        Some(render_markdown_with_base(&file.content, Some(&img_base)))
    } else {
        None
    };
    let latex_toc = if is_latex {
        Some(extract_latex_toc(&file.content))
    } else {
        None
    };
    let html_toc = if is_html {
        Some(extract_html_toc(&file.content))
    } else {
        None
    };
    Ok(Json(json!({
        "file": file,
        "is_markdown": is_markdown,
        "is_latex": is_latex,
        "is_html": is_html,
        "rendered": rendered,
        "latex_toc": latex_toc,
        "html_toc": html_toc,
    })))
}

#[derive(Deserialize)]
struct CompileLatexReq {
    path: String,
    #[serde(rename = "ref")]
    git_ref: Option<String>,
    content_override: Option<String>,
    root_path: Option<String>,
}

async fn compile_latex(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
    Json(req): Json<CompileLatexReq>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let branch = match req.git_ref.filter(|r| !r.trim().is_empty()) {
        Some(r) => r,
        None => client.get_repo(&owner, &repo).await?.default_branch,
    };
    let result = compile_repo_latex(
        &state.config,
        &client,
        &owner,
        &repo,
        &branch,
        &req.path,
        req.content_override,
        req.root_path,
    )
    .await?;
    Ok(Json(json!(result)))
}

async fn get_latex_pdf(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(pdf_id): Path<String>,
) -> Result<Response> {
    let _client = client_from_headers(&state, &headers)?;
    let bytes = read_cached_pdf(&state.config, &pdf_id)?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/pdf".to_string()),
            (header::CACHE_CONTROL, "private, max-age=300".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("inline; filename=\"{}.pdf\"", &pdf_id[..12]),
            ),
        ],
        bytes,
    )
        .into_response())
}

#[derive(Deserialize)]
struct SaveFileReq {
    path: String,
    content: String,
    sha: Option<String>,
    base_branch: String,
    message: String,
    /// "pr" (commit to existing PR branch or create new branch + PR) | "direct"
    mode: String,
    /// Optional existing PR head branch to commit directly onto
    target_branch: Option<String>,
    /// Optional new PR title & body when creating a new PR
    pr_title: Option<String>,
    pr_body: Option<String>,
    #[serde(default)]
    pr_draft: bool,
}

async fn save_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
    Json(req): Json<SaveFileReq>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let path = req.path.trim().trim_start_matches('/');
    if path.is_empty() {
        return Err(AppError::BadRequest("File path cannot be empty".into()));
    }
    let message = if req.message.trim().is_empty() {
        format!("docs: update {path}")
    } else {
        req.message.trim().to_string()
    };

    if req.mode == "direct" {
        let branch = req
            .target_branch
            .filter(|b| !b.is_empty())
            .unwrap_or_else(|| req.base_branch.clone());
        // Always resolve the latest blob SHA on the target branch so direct push to main
        // succeeds even if the editor was opened from a PR or another branch.
        let target_sha = match client.get_file(&owner, &repo, path, Some(&branch)).await {
            Ok(f) => Some(f.sha),
            Err(AppError::NotFound(_)) => None,
            Err(_) => req.sha.clone(),
        };
        let commit = client
            .commit_file(
                &owner,
                &repo,
                path,
                &req.content,
                &message,
                target_sha.as_deref(),
                &branch,
                None,
            )
            .await?;
        return Ok(Json(json!({
            "mode": "direct",
            "branch": branch,
            "commit": commit,
            "pr": null,
        })));
    }

    // PR mode
    if let Some(existing_branch) = req
        .target_branch
        .filter(|b| !b.is_empty() && b != &req.base_branch)
    {
        // Commit onto existing PR head branch
        let commit = client
            .commit_file(
                &owner,
                &repo,
                path,
                &req.content,
                &message,
                req.sha.as_deref(),
                &existing_branch,
                None,
            )
            .await?;

        // Look up open PR matching this head branch
        let open_prs = client.list_pulls(&owner, &repo, "open").await.unwrap_or_default();
        let existing_pr = open_prs
            .into_iter()
            .find(|p| p.head.git_ref == existing_branch);

        let pr = match existing_pr {
            Some(p) => p,
            None => {
                let raw_title = req
                    .pr_title
                    .filter(|t| !t.trim().is_empty())
                    .unwrap_or_else(|| format!("docs: update {path}"));
                let body = req
                    .pr_body
                    .unwrap_or_else(|| format!("Edited `{path}` via MarkPR."));
                client
                    .create_pull(
                        &owner,
                        &repo,
                        &raw_title,
                        &body,
                        &existing_branch,
                        &req.base_branch,
                        req.pr_draft,
                    )
                    .await?
            }
        };

        return Ok(Json(json!({
            "mode": "pr",
            "branch": existing_branch,
            "commit": commit,
            "pr": pr,
        })));
    }

    // Create a brand new branch + commit atomically, then open PR
    let slug: String = path
        .rsplit('/')
        .next()
        .unwrap_or("doc")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(28)
        .collect();
    let ts = Utc::now().format("%m%d-%H%M%S");
    let new_branch = format!("markpr/{}-{ts}", if slug.is_empty() { "doc" } else { &slug });

    let commit = client
        .commit_file(
            &owner,
            &repo,
            path,
            &req.content,
            &message,
            req.sha.as_deref(),
            &req.base_branch,
            Some(&new_branch),
        )
        .await?;

    let raw_title = req
        .pr_title
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| format!("docs: update {path}"));
    let body = req
        .pr_body
        .filter(|b| !b.trim().is_empty())
        .unwrap_or_else(|| format!("Document edit for `{path}` submitted via MarkPR."));

    let pr = client
        .create_pull(
            &owner,
            &repo,
            &raw_title,
            &body,
            &new_branch,
            &req.base_branch,
            req.pr_draft,
        )
        .await?;

    Ok(Json(json!({
        "mode": "pr",
        "branch": new_branch,
        "commit": commit,
        "pr": pr,
    })))
}

#[derive(Deserialize)]
struct StateQuery {
    state: Option<String>,
}

async fn list_pulls(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
    Query(q): Query<StateQuery>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let st = q.state.as_deref().unwrap_or("open");
    let pulls = client.list_pulls(&owner, &repo, st).await?;
    Ok(Json(json!({ "pulls": pulls })))
}

async fn get_pull_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo, index)): Path<(String, String, u64)>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let (pr, files, commits, reviews, issue_comments) = tokio::try_join!(
        client.get_pull(&owner, &repo, index),
        client.list_pull_files(&owner, &repo, index),
        client.list_pull_commits(&owner, &repo, index),
        client.list_pull_reviews(&owner, &repo, index),
        client.list_issue_comments(&owner, &repo, index),
    )?;

    // Determine last review commit SHA for Round Diff support
    let last_reviewed_commit = reviews
        .iter()
        .rev()
        .find(|r| !r.commit_id.is_empty() && r.commit_id != pr.head.sha)
        .map(|r| r.commit_id.clone());

    Ok(Json(json!({
        "pr": pr,
        "files": files,
        "commits": commits,
        "reviews": reviews,
        "conversation_count": issue_comments.len(),
        "last_reviewed_commit": last_reviewed_commit,
    })))
}

#[derive(Deserialize)]
struct PullDiffQuery {
    path: String,
    base_sha: Option<String>,
    head_sha: Option<String>,
}

fn is_image_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn is_figure_asset_path(path: &str) -> bool {
    if is_image_path(path) {
        return true;
    }
    let lower = path.to_ascii_lowercase();
    [".pdf", ".eps", ".tikz", ".pgf"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn is_binary_path(path: &str) -> bool {
    if is_image_path(path) {
        return true;
    }
    let lower = path.to_ascii_lowercase();
    [
        ".pdf", ".zip", ".gz", ".tar", ".tgz", ".bz2", ".xz", ".7z", ".woff", ".woff2", ".ttf",
        ".otf", ".ico", ".mp4", ".mov", ".webm", ".wav", ".mp3", ".wasm", ".bin", ".exe", ".so",
        ".dylib", ".pt", ".pth", ".safetensors",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

async fn get_pull_file_diff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo, index)): Path<(String, String, u64)>,
    Query(q): Query<PullDiffQuery>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let pr = client.get_pull(&owner, &repo, index).await?;

    let base_ref = q
        .base_sha
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| pr.base.sha.clone());
    let head_ref = q
        .head_sha
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| pr.head.sha.clone());

    let is_image = is_image_path(&q.path);
    let binary_by_ext = is_binary_path(&q.path);

    let (old_content, old_exists) = match client.get_file(&owner, &repo, &q.path, Some(&base_ref)).await {
        Ok(f) => (f.content, true),
        Err(AppError::NotFound(_)) => (String::new(), false),
        Err(e) => return Err(e),
    };
    let (new_content, new_sha, new_exists) =
        match client.get_file(&owner, &repo, &q.path, Some(&head_ref)).await {
            Ok(f) => (f.content, f.sha, true),
            Err(AppError::NotFound(_)) => (String::new(), String::new(), false),
            Err(e) => return Err(e),
        };

    let is_binary = binary_by_ext || old_content.contains('\0') || new_content.contains('\0');
    if is_binary {
        let encoded_path = q.path.trim_start_matches('/');
        let old_image_url = if is_image && old_exists {
            Some(format!(
                "/api/repos/{}/{}/raw/{}?ref={}",
                owner, repo, encoded_path, base_ref
            ))
        } else {
            None
        };
        let new_image_url = if is_image && new_exists {
            Some(format!(
                "/api/repos/{}/{}/raw/{}?ref={}",
                owner, repo, encoded_path, head_ref
            ))
        } else {
            None
        };
        return Ok(Json(json!({
            "path": q.path,
            "base_ref": base_ref,
            "head_ref": head_ref,
            "head_branch": pr.head.git_ref,
            "new_sha": new_sha,
            "old_content": "",
            "new_content": "",
            "is_latex": false,
            "is_html": false,
            "is_binary": true,
            "is_image": is_image,
            "old_image_url": old_image_url,
            "new_image_url": new_image_url,
            "rendered_new": { "html": "", "toc": [], "line_count": 0 },
            "latex_toc": null,
            "html_toc": null,
            "diff": { "stats": { "additions": 0, "deletions": 0 }, "hunks": [], "rich_blocks": [] },
        })));
    }

    let img_base = ImageBase {
        owner: owner.clone(),
        repo: repo.clone(),
        doc_path: q.path.clone(),
        git_ref: Some(head_ref.clone()),
    };
    let is_latex = is_latex_path(&q.path);
    let is_html = is_html_path(&q.path);
    let is_markdown = is_markdown_path(&q.path);
    let mut diff = if is_html {
        compute_source_only_diff(&old_content, &new_content)
    } else {
        compute_diff_with_options(&old_content, &new_content, Some(&img_base), is_latex)
    };
    if !is_html && (is_latex || is_markdown) {
        let (base_tree_res, head_tree_res) = tokio::join!(
            client.get_tree(&owner, &repo, &base_ref),
            client.get_tree(&owner, &repo, &head_ref),
        );
        let mut changed_assets: HashMap<String, String> = HashMap::new();
        if let Ok(head_tree) = head_tree_res {
            let base_blobs: HashMap<String, String> = base_tree_res
                .unwrap_or_default()
                .into_iter()
                .filter(|e| e.entry_type == "blob" && is_figure_asset_path(&e.path))
                .map(|e| (e.path, e.sha))
                .collect();
            for entry in head_tree {
                if entry.entry_type != "blob" || !is_figure_asset_path(&entry.path) {
                    continue;
                }
                match base_blobs.get(&entry.path) {
                    None => {
                        changed_assets.insert(entry.path, "added".to_string());
                    }
                    Some(old_sha) if old_sha != &entry.sha => {
                        changed_assets.insert(entry.path, "modified".to_string());
                    }
                    _ => {}
                }
            }
        }
        let ctx = ChangedAssetContext {
            doc_path: &q.path,
            changed_assets: &changed_assets,
            owner: &owner,
            repo: &repo,
            base_ref: &base_ref,
            head_ref: &head_ref,
        };
        augment_diff_with_changed_figures(&mut diff, &old_content, &new_content, is_latex, &ctx);
    }
    let rendered_new = if is_html {
        RenderedMarkdown {
            html: String::new(),
            toc: Vec::new(),
            line_count: new_content.lines().count(),
        }
    } else {
        render_markdown_with_base(&new_content, Some(&img_base))
    };
    let latex_toc = if is_latex {
        Some(extract_latex_toc(&new_content))
    } else {
        None
    };
    let html_toc = if is_html {
        Some(extract_html_toc(&new_content))
    } else {
        None
    };

    Ok(Json(json!({
        "path": q.path,
        "base_ref": base_ref,
        "head_ref": head_ref,
        "head_branch": pr.head.git_ref,
        "new_sha": new_sha,
        "old_content": old_content,
        "new_content": new_content,
        "is_latex": is_latex,
        "is_html": is_html,
        "is_binary": false,
        "is_image": false,
        "rendered_new": rendered_new,
        "latex_toc": latex_toc,
        "html_toc": html_toc,
        "diff": diff,
    })))
}

#[derive(Deserialize)]
struct AnnotatePullReq {
    path: String,
    line_start: usize,
    line_end: usize,
    #[serde(default)]
    quote: String,
    #[serde(default)]
    prefix: String,
    #[serde(default)]
    suffix: String,
    #[serde(default = "default_kind")]
    kind: String,
    body: String,
    commit_id: Option<String>,
    /// Set true when commenting on a deleted old-file line in source diff
    #[serde(default)]
    on_old_line: bool,
}

fn default_kind() -> String {
    "comment".into()
}

async fn annotate_pull(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo, index)): Path<(String, String, u64)>,
    Json(req): Json<AnnotatePullReq>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    if req.body.trim().is_empty() {
        return Err(AppError::BadRequest("Annotation comment cannot be empty".into()));
    }

    let anchor = AnnotationAnchor {
        path: req.path.clone(),
        line_start: req.line_start.max(1),
        line_end: req.line_end.max(req.line_start.max(1)),
        quote: req.quote,
        prefix: req.prefix,
        suffix: req.suffix,
        kind: req.kind,
    };
    let encoded_body = encode_annotated_body(&req.body, &anchor);

    let pr = client.get_pull(&owner, &repo, index).await?;
    let commit_sha = req
        .commit_id
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| pr.head.sha.clone());

    let (new_pos, old_pos) = if req.on_old_line {
        (0, anchor.line_start as i64)
    } else {
        (anchor.line_start as i64, 0)
    };

    let inline_comment = CreateReviewCommentInput {
        path: req.path.clone(),
        body: encoded_body.clone(),
        new_position: new_pos,
        old_position: old_pos,
    };

    match client
        .create_pull_review(
            &owner,
            &repo,
            index,
            "COMMENT",
            "",
            Some(&commit_sha),
            vec![inline_comment],
        )
        .await
    {
        Ok(review) => Ok(Json(json!({
            "delivery": "pr_review_comment",
            "review": review,
        }))),
        Err(_) => {
            // Line may be outside PR diff hunk; gracefully fall back to anchored PR conversation comment
            let header = format!(
                "**[{} : L{}{}]**\n\n{}",
                anchor.path,
                anchor.line_start,
                if anchor.line_end > anchor.line_start {
                    format!("-{}", anchor.line_end)
                } else {
                    String::new()
                },
                encoded_body
            );
            let comment = client
                .create_issue_comment(&owner, &repo, index, &header)
                .await?;
            Ok(Json(json!({
                "delivery": "pr_conversation_fallback",
                "comment": comment,
            })))
        }
    }
}

#[derive(Deserialize)]
struct SubmitReviewReq {
    /// "COMMENT" | "APPROVED" | "REQUEST_CHANGES"
    event: String,
    #[serde(default)]
    body: String,
    commit_id: Option<String>,
}

async fn submit_review(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo, index)): Path<(String, String, u64)>,
    Json(req): Json<SubmitReviewReq>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let event = match req.event.to_uppercase().as_str() {
        "APPROVED" | "APPROVE" => "APPROVED",
        "REQUEST_CHANGES" => "REQUEST_CHANGES",
        _ => "COMMENT",
    };
    let review = client
        .create_pull_review(
            &owner,
            &repo,
            index,
            event,
            &req.body,
            req.commit_id.as_deref(),
            vec![],
        )
        .await?;
    Ok(Json(json!({ "review": review })))
}

#[derive(Deserialize)]
struct MergePullReq {
    #[serde(default = "default_merge_method")]
    method: String,
    message: Option<String>,
    #[serde(default)]
    delete_branch: bool,
}

fn default_merge_method() -> String {
    "squash".into()
}

async fn merge_pull(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo, index)): Path<(String, String, u64)>,
    Json(req): Json<MergePullReq>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let method = match req.method.as_str() {
        "merge" | "squash" | "rebase" => req.method.as_str(),
        _ => "squash",
    };
    client
        .merge_pull(
            &owner,
            &repo,
            index,
            method,
            req.message.as_deref(),
            req.delete_branch,
        )
        .await?;
    Ok(Json(json!({ "merged": true })))
}

async fn list_issues(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
    Query(q): Query<StateQuery>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let st = q.state.as_deref().unwrap_or("open");
    let issues = client.list_issues(&owner, &repo, st).await?;
    Ok(Json(json!({ "issues": issues })))
}

#[derive(Deserialize)]
struct AnnotateIssueReq {
    path: String,
    line_start: usize,
    line_end: usize,
    #[serde(default)]
    quote: String,
    #[serde(default)]
    prefix: String,
    #[serde(default)]
    suffix: String,
    #[serde(default = "default_kind")]
    kind: String,
    body: String,
    /// If true, opens a fresh standalone issue instead of appending to the doc tracking issue
    #[serde(default)]
    standalone_issue: bool,
    issue_title: Option<String>,
}

async fn annotate_issue(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
    Json(req): Json<AnnotateIssueReq>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    if req.body.trim().is_empty() {
        return Err(AppError::BadRequest("Annotation comment cannot be empty".into()));
    }

    let anchor = AnnotationAnchor {
        path: req.path.clone(),
        line_start: req.line_start.max(1),
        line_end: req.line_end.max(req.line_start.max(1)),
        quote: req.quote,
        prefix: req.prefix,
        suffix: req.suffix,
        kind: req.kind,
    };
    let encoded_body = encode_annotated_body(&req.body, &anchor);
    let label_id = client.ensure_markpr_label(&owner, &repo).await;
    let labels = label_id.into_iter().collect::<Vec<_>>();

    if req.standalone_issue {
        let title = req
            .issue_title
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| {
                let preview: String = req.body.trim().chars().take(48).collect();
                format!("[{}] {}", req.path, preview)
            });
        let issue = client
            .create_issue(&owner, &repo, &title, &encoded_body, labels)
            .await?;
        return Ok(Json(json!({
            "delivery": "new_issue",
            "issue": issue,
        })));
    }

    // Reuse or create tracking issue `[Doc Review] <path>`
    let tracking_title = format!("[Doc Review] {}", req.path);
    let open_issues = client.list_issues(&owner, &repo, "open").await?;
    let issue = if let Some(found) = open_issues.into_iter().find(|i| i.title == tracking_title) {
        found
    } else {
        let intro = format!(
            "Document review annotations for `{}` created via MarkPR.\n\nEach comment below is anchored to exact lines and excerpts.",
            req.path
        );
        client
            .create_issue(&owner, &repo, &tracking_title, &intro, labels)
            .await?
    };

    let comment = client
        .create_issue_comment(&owner, &repo, issue.number, &encoded_body)
        .await?;

    Ok(Json(json!({
        "delivery": "doc_tracking_issue",
        "issue": issue,
        "comment": comment,
    })))
}

#[derive(Deserialize)]
struct BatchAnnotateIssueReq {
    path: String,
    #[serde(rename = "ref")]
    git_ref: Option<String>,
    title: Option<String>,
    summary: Option<String>,
    items: Vec<BatchAnnotationItem>,
}

async fn annotate_issue_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
    Json(req): Json<BatchAnnotateIssueReq>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    if req.items.is_empty() {
        return Err(AppError::BadRequest("No staged comments to submit".into()));
    }
    let body = encode_batch_body(
        &req.path,
        req.git_ref.as_deref(),
        req.summary.as_deref(),
        &req.items,
    );
    let title = req
        .title
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| {
            format!(
                "[Doc Review] {} ({} comments)",
                req.path,
                req.items.len()
            )
        });
    let label_id = client.ensure_markpr_label(&owner, &repo).await;
    let labels = label_id.into_iter().collect::<Vec<_>>();
    let issue = client
        .create_issue(&owner, &repo, &title, &body, labels)
        .await?;
    Ok(Json(json!({
        "delivery": "merged_issue",
        "issue": issue,
        "count": req.items.len(),
    })))
}

#[derive(Deserialize)]
struct BatchAnnotatePullReq {
    path: String,
    #[serde(rename = "ref")]
    git_ref: Option<String>,
    summary: Option<String>,
    items: Vec<BatchAnnotationItem>,
}

async fn annotate_pull_batch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo, index)): Path<(String, String, u64)>,
    Json(req): Json<BatchAnnotatePullReq>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    if req.items.is_empty() {
        return Err(AppError::BadRequest("No staged comments to submit".into()));
    }
    let body = encode_batch_body(
        &req.path,
        req.git_ref.as_deref(),
        req.summary.as_deref(),
        &req.items,
    );
    let comment = client
        .create_issue_comment(&owner, &repo, index, &body)
        .await?;
    Ok(Json(json!({
        "delivery": "pr_batch_comment",
        "comment": comment,
        "count": req.items.len(),
    })))
}

async fn list_issue_comments(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo, index)): Path<(String, String, u64)>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let comments = client.list_issue_comments(&owner, &repo, index).await?;
    Ok(Json(json!({ "comments": comments })))
}

#[derive(Deserialize)]
struct PostCommentReq {
    body: String,
}

async fn post_issue_comment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo, index)): Path<(String, String, u64)>,
    Json(req): Json<PostCommentReq>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    if req.body.trim().is_empty() {
        return Err(AppError::BadRequest("Comment body cannot be empty".into()));
    }
    let comment = client
        .create_issue_comment(&owner, &repo, index, &req.body)
        .await?;
    Ok(Json(json!({ "comment": comment })))
}

#[derive(Deserialize)]
struct UpdateIssueStateReq {
    state: String,
}

async fn update_issue_state(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo, index)): Path<(String, String, u64)>,
    Json(req): Json<UpdateIssueStateReq>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let st = if req.state == "closed" { "closed" } else { "open" };
    let issue = client.update_issue_state(&owner, &repo, index, st).await?;
    Ok(Json(json!({ "issue": issue })))
}

#[derive(Deserialize)]
struct AnnotationsQuery {
    path: Option<String>,
    pr: Option<u64>,
    #[serde(rename = "ref")]
    git_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UnifiedAnnotation {
    pub id: String,
    pub source: String, // "pr_review" | "pr_comment" | "issue" | "issue_comment"
    pub issue_or_pr: u64,
    pub path: String,
    pub line_start: usize,
    pub line_end: usize,
    pub quote: String,
    pub kind: String,
    pub body: String,
    pub author: String,
    pub avatar_url: String,
    pub created_at: String,
    pub resolved: bool,
    pub html_url: String,
}

pub async fn collect_annotations(
    client: &GiteaClient,
    owner: &str,
    repo: &str,
    path_filter: Option<&str>,
    pr_index: Option<u64>,
    file_content: Option<&str>,
) -> Result<(Vec<UnifiedAnnotation>, String)> {
    let mut items = Vec::new();

    if let Some(pr_num) = pr_index {
        let (reviews, conv_comments) = tokio::try_join!(
            client.list_pull_reviews(owner, repo, pr_num),
            client.list_issue_comments(owner, repo, pr_num),
        )?;

        let review_comments = client
            .list_all_pull_review_comments(owner, repo, pr_num, &reviews)
            .await;
        for c in review_comments {
            if let Some(pf) = path_filter {
                if !c.path.is_empty() && c.path != pf {
                    continue;
                }
            }
            let parsed = parse_annotated_body(&c.body);
            let default_line = if c.position > 0 {
                c.position as usize
            } else if c.original_position > 0 {
                c.original_position as usize
            } else {
                1
            };
            let (ls, le, quote, kind) = if let Some(ref a) = parsed.anchor {
                let (rs, re) = file_content
                    .map(|fc| reanchor_lines(fc, a))
                    .unwrap_or((a.line_start, a.line_end));
                (rs, re, a.quote.clone(), a.kind.clone())
            } else {
                (default_line, default_line, String::new(), "comment".into())
            };
            let (author, avatar_url) = c
                .user
                .map(|u| (u.login, u.avatar_url))
                .unwrap_or_else(|| ("unknown".into(), String::new()));

            items.push(UnifiedAnnotation {
                id: format!("pr-rev-{}", c.id),
                source: "pr_review".into(),
                issue_or_pr: pr_num,
                path: c.path,
                line_start: ls,
                line_end: le,
                quote,
                kind,
                body: parsed.comment_body,
                author,
                avatar_url,
                created_at: c.created_at,
                resolved: c.resolver.is_some(),
                html_url: c.html_url.unwrap_or_default(),
            });
        }

        for c in conv_comments {
            if let Some(batch) = parse_batch_body(&c.body) {
                for (bidx, bi) in batch.items.into_iter().enumerate() {
                    if let Some(pf) = path_filter {
                        if bi.path != pf {
                            continue;
                        }
                    }
                    let temp_anchor = AnnotationAnchor {
                        path: bi.path.clone(),
                        line_start: bi.line_start,
                        line_end: bi.line_end,
                        quote: bi.quote.clone(),
                        prefix: bi.prefix.clone(),
                        suffix: bi.suffix.clone(),
                        kind: "comment".into(),
                    };
                    let (ls, le) = file_content
                        .map(|fc| reanchor_lines(fc, &temp_anchor))
                        .unwrap_or((bi.line_start, bi.line_end));
                    items.push(UnifiedAnnotation {
                        id: format!("pr-batch-{}-{bidx}", c.id),
                        source: "pr_comment".into(),
                        issue_or_pr: pr_num,
                        path: bi.path,
                        line_start: ls,
                        line_end: le,
                        quote: bi.quote,
                        kind: "comment".into(),
                        body: bi.body,
                        author: c.user.login.clone(),
                        avatar_url: c.user.avatar_url.clone(),
                        created_at: c.created_at.clone(),
                        resolved: false,
                        html_url: c.html_url.clone().unwrap_or_default(),
                    });
                }
                continue;
            }
            let parsed = parse_annotated_body(&c.body);
            if let Some(ref a) = parsed.anchor {
                if let Some(pf) = path_filter {
                    if a.path != pf {
                        continue;
                    }
                }
                let (ls, le) = file_content
                    .map(|fc| reanchor_lines(fc, a))
                    .unwrap_or((a.line_start, a.line_end));
                // Strip optional **[path : Lx]** prefix we add on fallback
                let clean_body = strip_fallback_prefix(&parsed.comment_body);
                items.push(UnifiedAnnotation {
                    id: format!("pr-cmt-{}", c.id),
                    source: "pr_comment".into(),
                    issue_or_pr: pr_num,
                    path: a.path.clone(),
                    line_start: ls,
                    line_end: le,
                    quote: a.quote.clone(),
                    kind: a.kind.clone(),
                    body: clean_body,
                    author: c.user.login,
                    avatar_url: c.user.avatar_url,
                    created_at: c.created_at,
                    resolved: false,
                    html_url: c.html_url.unwrap_or_default(),
                });
            } else if path_filter.is_none() {
                items.push(UnifiedAnnotation {
                    id: format!("pr-cmt-{}", c.id),
                    source: "pr_comment".into(),
                    issue_or_pr: pr_num,
                    path: String::new(),
                    line_start: 0,
                    line_end: 0,
                    quote: String::new(),
                    kind: "comment".into(),
                    body: parsed.comment_body,
                    author: c.user.login,
                    avatar_url: c.user.avatar_url,
                    created_at: c.created_at,
                    resolved: false,
                    html_url: c.html_url.unwrap_or_default(),
                });
            }
        }
    }

    // Also pull doc-linked issues & their anchored comments (single and merged batch issues)
    if let Ok(open_issues) = client.list_issues(owner, repo, "open").await {
        for issue in open_issues {
            if let Some(batch) = parse_batch_body(&issue.body) {
                let mut matched_any = false;
                for (bidx, bi) in batch.items.into_iter().enumerate() {
                    if let Some(pf) = path_filter {
                        if bi.path != pf {
                            continue;
                        }
                    }
                    matched_any = true;
                    let temp_anchor = AnnotationAnchor {
                        path: bi.path.clone(),
                        line_start: bi.line_start,
                        line_end: bi.line_end,
                        quote: bi.quote.clone(),
                        prefix: bi.prefix.clone(),
                        suffix: bi.suffix.clone(),
                        kind: "comment".into(),
                    };
                    let (ls, le) = file_content
                        .map(|fc| reanchor_lines(fc, &temp_anchor))
                        .unwrap_or((bi.line_start, bi.line_end));
                    items.push(UnifiedAnnotation {
                        id: format!("issue-batch-{}-{bidx}", issue.number),
                        source: "issue".into(),
                        issue_or_pr: issue.number,
                        path: bi.path,
                        line_start: ls,
                        line_end: le,
                        quote: bi.quote,
                        kind: "comment".into(),
                        body: bi.body,
                        author: issue.user.login.clone(),
                        avatar_url: issue.user.avatar_url.clone(),
                        created_at: issue.created_at.clone(),
                        resolved: issue.state == "closed",
                        html_url: issue.html_url.clone(),
                    });
                }
                if matched_any {
                    continue;
                }
            }

            let is_doc_tracking = path_filter
                .map(|pf| issue.title == format!("[Doc Review] {pf}"))
                .unwrap_or_else(|| issue.title.starts_with("[Doc Review] "));

            let parsed_issue = parse_annotated_body(&issue.body);
            let issue_matches_path = parsed_issue
                .anchor
                .as_ref()
                .map(|a| path_filter.map(|pf| a.path == pf).unwrap_or(true))
                .unwrap_or(false);

            if issue_matches_path {
                if let Some(ref a) = parsed_issue.anchor {
                    let (ls, le) = file_content
                        .map(|fc| reanchor_lines(fc, a))
                        .unwrap_or((a.line_start, a.line_end));
                    items.push(UnifiedAnnotation {
                        id: format!("issue-{}", issue.number),
                        source: "issue".into(),
                        issue_or_pr: issue.number,
                        path: a.path.clone(),
                        line_start: ls,
                        line_end: le,
                        quote: a.quote.clone(),
                        kind: a.kind.clone(),
                        body: parsed_issue.comment_body.clone(),
                        author: issue.user.login.clone(),
                        avatar_url: issue.user.avatar_url.clone(),
                        created_at: issue.created_at.clone(),
                        resolved: issue.state == "closed",
                        html_url: issue.html_url.clone(),
                    });
                }
            }

            if is_doc_tracking || issue_matches_path {
                if let Ok(comments) = client.list_issue_comments(owner, repo, issue.number).await {
                    for c in comments {
                        let parsed = parse_annotated_body(&c.body);
                        if let Some(ref a) = parsed.anchor {
                            if let Some(pf) = path_filter {
                                if a.path != pf {
                                    continue;
                                }
                            }
                            let (ls, le) = file_content
                                .map(|fc| reanchor_lines(fc, a))
                                .unwrap_or((a.line_start, a.line_end));
                            items.push(UnifiedAnnotation {
                                id: format!("issue-cmt-{}", c.id),
                                source: "issue_comment".into(),
                                issue_or_pr: issue.number,
                                path: a.path.clone(),
                                line_start: ls,
                                line_end: le,
                                quote: a.quote.clone(),
                                kind: a.kind.clone(),
                                body: parsed.comment_body,
                                author: c.user.login,
                                avatar_url: c.user.avatar_url,
                                created_at: c.created_at,
                                resolved: issue.state == "closed",
                                html_url: c.html_url.unwrap_or_else(|| issue.html_url.clone()),
                            });
                        }
                    }
                }
            }
        }
    }

    items.sort_by(|a, b| {
        a.resolved
            .cmp(&b.resolved)
            .then_with(|| a.line_start.cmp(&b.line_start))
            .then_with(|| a.created_at.cmp(&b.created_at))
    });

    let prompt = format_agent_prompt(owner, repo, pr_index, path_filter, &items);
    Ok((items, prompt))
}

async fn get_annotations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((owner, repo)): Path<(String, String)>,
    Query(q): Query<AnnotationsQuery>,
) -> Result<Json<Value>> {
    let client = client_from_headers(&state, &headers)?;
    let content = if let Some(ref p) = q.path {
        client
            .get_file(&owner, &repo, p, q.git_ref.as_deref())
            .await
            .ok()
            .map(|f| f.content)
    } else {
        None
    };

    let (annotations, agent_prompt) = collect_annotations(
        &client,
        &owner,
        &repo,
        q.path.as_deref(),
        q.pr,
        content.as_deref(),
    )
    .await?;

    Ok(Json(json!({
        "annotations": annotations,
        "agent_prompt": agent_prompt,
    })))
}

fn strip_fallback_prefix(body: &str) -> String {
    if body.starts_with("**[") {
        if let Some(idx) = body.find("]**\n\n") {
            let rest = &body[idx + 5..];
            // Also strip repeated quote lines if present
            let stripped_lines: Vec<&str> = rest
                .lines()
                .skip_while(|l| l.starts_with("> ") || l.trim().is_empty())
                .collect();
            if !stripped_lines.is_empty() {
                return stripped_lines.join("\n").trim().to_string();
            }
            return rest.trim().to_string();
        }
    }
    body.to_string()
}

pub fn format_agent_prompt(
    owner: &str,
    repo: &str,
    pr_index: Option<u64>,
    path_filter: Option<&str>,
    items: &[UnifiedAnnotation],
) -> String {
    let unresolved: Vec<&UnifiedAnnotation> = items.iter().filter(|a| !a.resolved).collect();
    if unresolved.is_empty() {
        return "No unresolved review annotations found.".to_string();
    }

    let mut out = String::new();
    out.push_str(&format!(
        "Please address the following review annotations for `{owner}/{repo}`"
    ));
    if let Some(pr) = pr_index {
        out.push_str(&format!(" (PR #{pr})"));
    }
    if let Some(p) = path_filter {
        out.push_str(&format!(" on `{p}`"));
    }
    out.push_str(":\n\n");

    for (idx, item) in unresolved.iter().enumerate() {
        let loc = if item.line_start > 0 {
            if item.line_end > item.line_start {
                format!("{}:L{}-L{}", item.path, item.line_start, item.line_end)
            } else {
                format!("{}:L{}", item.path, item.line_start)
            }
        } else {
            item.path.clone()
        };
        out.push_str(&format!(
            "{}. **[{}]** (#{}, by @{})\n",
            idx + 1,
            loc,
            item.issue_or_pr,
            item.author
        ));
        if !item.quote.trim().is_empty() {
            out.push_str(&format!("   - Excerpt: `{}`\n", item.quote.replace('\n', " ")));
        }
        out.push_str(&format!("   - Request: {}\n\n", item.body.replace('\n', "\n     ")));
    }

    out.push_str("After editing, commit and push your changes to the PR branch (using one sentence per line for clean Markdown diffs) and reply with a concise summary.");
    out
}

fn is_markdown_path(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.ends_with(".md")
        || lower.ends_with(".markdown")
        || lower.ends_with(".mdx")
        || lower.ends_with(".mkd")
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    fn test_app() -> Router {
        build_router(AppConfig {
            bind: "127.0.0.1:0".into(),
            default_gitea_url: Some("http://127.0.0.1:3000".into()),
            public_gitea_url: Some("https://git.example.com".into()),
            default_token: None,
            default_github_token: None,
            allow_custom_url: true,
            tectonic_bin: None,
            tectonic_cache_dir: None,
            tectonic_offline: false,
            latex_work_dir: "/tmp/markpr-latex-test".into(),
        })
    }

    #[tokio::test]
    async fn health_config_render_and_diff_endpoints_work() {
        let app = test_app();

        let res = app
            .clone()
            .oneshot(Request::get("/api/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let res = app
            .clone()
            .oneshot(Request::get("/api/config").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let res = app
            .clone()
            .oneshot(
                Request::post("/api/render")
                    .header("content-type", "application/json")
                    .body(Body::from(r##"{"content":"# Hello\n\nMath $x^2$."}"##))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let res = app
            .clone()
            .oneshot(
                Request::post("/api/diff")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"old_content":"Hello world\n","new_content":"Hello MarkPR\n"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let res = app
            .clone()
            .oneshot(
                Request::post("/api/diff")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"old_content":"<h1>Old</h1>\n","new_content":"<h1>New</h1>\n","path":"reports/index.html"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[test]
    fn preview_asset_response_sets_mime_and_sandbox_csp() {
        let html_resp = build_asset_response(
            "docs/report.html",
            b"<h1>Hello</h1>".to_vec(),
            "text/plain; charset=utf-8".into(),
        );
        assert_eq!(
            html_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/html; charset=utf-8"
        );
        assert!(html_resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("sandbox "));

        let css_resp = build_asset_response(
            "docs/style.css",
            b"body { color: #111; }".to_vec(),
            "text/plain".into(),
        );
        assert_eq!(
            css_resp.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/css; charset=utf-8"
        );
        assert!(css_resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .is_none());
    }

    #[test]
    fn default_gitea_token_never_leaks_to_github_or_other_hosts() {
        let state = AppState {
            config: Arc::new(AppConfig {
                bind: "127.0.0.1:0".into(),
                default_gitea_url: Some("http://127.0.0.1:3000".into()),
                public_gitea_url: Some("https://git.example.com".into()),
                default_token: Some("gitea-secret-token".into()),
                default_github_token: None,
                allow_custom_url: true,
                tectonic_bin: None,
                tectonic_cache_dir: None,
                tectonic_offline: false,
                latex_work_dir: "/tmp/markpr-latex-test".into(),
            }),
        };

        // 1. Default Gitea URL can use default_token
        let mut h_gitea = HeaderMap::new();
        h_gitea.insert("x-gitea-url", "https://git.example.com".parse().unwrap());
        let gitea_client = client_from_headers(&state, &h_gitea).unwrap();
        assert_eq!(gitea_client.provider(), ForgeProvider::Gitea);

        // 2. GitHub URL without explicit token MUST NOT fall back to Gitea's default_token
        let mut h_github = HeaderMap::new();
        h_github.insert("x-gitea-url", "https://github.com".parse().unwrap());
        h_github.insert("x-markpr-provider", "github".parse().unwrap());
        let err = client_from_headers(&state, &h_github).err().unwrap();
        assert!(matches!(err, AppError::Unauthorized(_)));

        // 3. Stale Gitea token cookie MUST NOT be sent when header explicitly switches to GitHub URL
        h_github.insert(
            header::COOKIE,
            "markpr_url=https%3A%2F%2Fgit.example.com; markpr_token=stale-gitea-tok"
                .parse()
                .unwrap(),
        );
        let err = client_from_headers(&state, &h_github).err().unwrap();
        assert!(matches!(err, AppError::Unauthorized(_)));

        // 4. Explicit GitHub token succeeds with GitHub provider
        h_github.insert("x-gitea-token", "ghp_real_user_token".parse().unwrap());
        let gh_client = client_from_headers(&state, &h_github).unwrap();
        assert_eq!(gh_client.provider(), ForgeProvider::GitHub);
    }
}
