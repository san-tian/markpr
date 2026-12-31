use crate::api::collect_annotations;
use crate::config::{GiteaCliAuth, PrCommands, ReviewCommands};
use crate::error::{AppError, Result};
use crate::gitea::{ForgeProvider, GiteaClient};

fn split_repo(repo: &str) -> Result<(String, String)> {
    let mut parts = repo.trim().splitn(2, '/');
    let owner = parts.next().unwrap_or("").trim();
    let name = parts.next().unwrap_or("").trim();
    if owner.is_empty() || name.is_empty() {
        return Err(AppError::BadRequest(
            "Repository must be in `owner/repo` format".into(),
        ));
    }
    Ok((owner.to_string(), name.to_string()))
}

fn client_from_cli(auth: &GiteaCliAuth) -> Result<GiteaClient> {
    let explicit_provider = ForgeProvider::from_str_opt(Some(&auth.provider));
    let url = auth
        .gitea_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            std::env::var("MARKPR_FORGE_URL")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            if explicit_provider == Some(ForgeProvider::GitHub) {
                Some("https://github.com".to_string())
            } else {
                None
            }
        })
        .ok_or_else(|| {
            AppError::BadRequest(
                "Missing forge URL: pass --url / --gitea-url, set GITEA_URL, or pass --provider github".into(),
            )
        })?;

    let provider = explicit_provider.unwrap_or_else(|| ForgeProvider::detect_from_url(&url));

    let token = auth
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            if provider == ForgeProvider::GitHub {
                std::env::var("GITHUB_TOKEN")
                    .ok()
                    .or_else(|| std::env::var("GH_TOKEN").ok())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            } else {
                None
            }
        })
        .ok_or_else(|| {
            let hint = match provider {
                ForgeProvider::GitHub => "pass --token or set GITHUB_TOKEN",
                ForgeProvider::Gitea => "pass --token or set GITEA_TOKEN",
            };
            AppError::Unauthorized(format!("Missing {} token ({hint})", provider.display_name()))
        })?;

    GiteaClient::new_with_provider(&url, &token, None, provider)
}

pub async fn run_review(action: ReviewCommands) -> Result<()> {
    match action {
        ReviewCommands::List {
            auth,
            pr,
            path,
            json,
        } => {
            let (owner, repo) = split_repo(&auth.repo)?;
            let client = client_from_cli(&auth)?;
            let content = if let Some(ref p) = path {
                let git_ref = if let Some(pr_num) = pr {
                    client.get_pull(&owner, &repo, pr_num).await.ok().map(|p| p.head.sha)
                } else {
                    None
                };
                client
                    .get_file(&owner, &repo, p, git_ref.as_deref())
                    .await
                    .ok()
                    .map(|f| f.content)
            } else {
                None
            };
            let (items, prompt) = collect_annotations(
                &client,
                &owner,
                &repo,
                path.as_deref(),
                pr,
                content.as_deref(),
            )
            .await?;

            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&items)
                        .map_err(|e| AppError::Internal(e.to_string()))?
                );
            } else {
                println!("{prompt}");
            }
            Ok(())
        }
        ReviewCommands::Reply { auth, issue, body } => {
            let (owner, repo) = split_repo(&auth.repo)?;
            let client = client_from_cli(&auth)?;
            let c = client
                .create_issue_comment(&owner, &repo, issue, &body)
                .await?;
            println!(
                "Posted comment #{} ({})",
                c.id,
                c.html_url.unwrap_or_default()
            );
            Ok(())
        }
    }
}

pub async fn run_pr(action: PrCommands) -> Result<()> {
    match action {
        PrCommands::Open {
            auth,
            head,
            base,
            title,
            body,
            draft,
        } => {
            let (owner, repo) = split_repo(&auth.repo)?;
            let client = client_from_cli(&auth)?;
            let pr = client
                .create_pull(&owner, &repo, &title, &body, &head, &base, draft)
                .await?;
            println!("Opened PR #{}: {} ({})", pr.number, pr.title, pr.html_url);
            if let Ok(markpr_url) = std::env::var("MARKPR_URL") {
                let base_url = markpr_url.trim().trim_end_matches('/');
                if !base_url.is_empty() {
                    let enc_owner = urlencoding::encode(&owner);
                    let enc_repo = urlencoding::encode(&repo);
                    println!(
                        "MarkPR Diff:    {base_url}/{enc_owner}/{enc_repo}/pulls/{}",
                        pr.number
                    );
                    println!(
                        "MarkPR Preview: {base_url}/{enc_owner}/{enc_repo}/pulls/{}/preview",
                        pr.number
                    );
                }
            }
            Ok(())
        }
    }
}
