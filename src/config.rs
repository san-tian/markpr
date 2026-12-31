use clap::{Args, Parser, Subcommand};

#[derive(Parser, Debug)]
#[command(
    name = "markpr",
    version,
    about = "Gitea/Forgejo & GitHub-native Markdown and LaTeX studio for editing, rich diffs, annotations, and AI-agent review loops"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Option<Commands>,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Run the MarkPR web server
    Serve(ServeArgs),
    /// Inspect or reply to document review annotations (for AI agents & CLI workflows)
    Review {
        #[command(subcommand)]
        action: ReviewCommands,
    },
    /// Pull request helpers for CLI and AI agents
    Pr {
        #[command(subcommand)]
        action: PrCommands,
    },
}

#[derive(Args, Debug, Clone)]
pub struct ServeArgs {
    /// Address to listen on
    #[arg(long, env = "MARKPR_BIND", default_value = "0.0.0.0:3080")]
    pub bind: String,

    /// Default Gitea/Forgejo base URL used by the server (e.g. http://127.0.0.1:3000)
    #[arg(long, env = "MARKPR_DEFAULT_GITEA_URL")]
    pub default_gitea_url: Option<String>,

    /// Optional public browser URL for Gitea links when server accesses Gitea via an internal address
    #[arg(long, env = "MARKPR_PUBLIC_GITEA_URL")]
    pub public_gitea_url: Option<String>,

    /// Optional fallback Gitea Personal Access Token for private single-user deployments
    #[arg(long, env = "MARKPR_DEFAULT_TOKEN")]
    pub default_token: Option<String>,

    /// Optional fallback GitHub Personal Access Token for private single-user deployments
    #[arg(long, env = "MARKPR_DEFAULT_GITHUB_TOKEN")]
    pub default_github_token: Option<String>,

    /// Whether users can specify a custom Gitea URL in the browser UI
    #[arg(long, env = "MARKPR_ALLOW_CUSTOM_URL", default_value_t = true)]
    pub allow_custom_url: bool,

    /// Optional path to the Tectonic LaTeX compiler binary (auto-detected on PATH if unset)
    #[arg(long, env = "MARKPR_TECTONIC_BIN")]
    pub tectonic_bin: Option<String>,

    /// Optional Tectonic cache directory (passed via XDG_CACHE_HOME when compiling LaTeX)
    #[arg(long, env = "MARKPR_TECTONIC_CACHE_DIR")]
    pub tectonic_cache_dir: Option<String>,

    /// Force offline Tectonic compilation using only locally cached TeX bundles (-C)
    #[arg(long, env = "MARKPR_TECTONIC_OFFLINE", default_value_t = false)]
    pub tectonic_offline: bool,

    /// Directory for caching compiled LaTeX PDFs and repo asset blobs
    #[arg(long, env = "MARKPR_LATEX_WORK_DIR", default_value = "/tmp/markpr-latex-cache")]
    pub latex_work_dir: String,
}

impl Default for ServeArgs {
    fn default() -> Self {
        Self {
            bind: std::env::var("MARKPR_BIND").unwrap_or_else(|_| "0.0.0.0:3080".to_string()),
            default_gitea_url: std::env::var("MARKPR_DEFAULT_GITEA_URL").ok().filter(|s| !s.trim().is_empty()),
            public_gitea_url: std::env::var("MARKPR_PUBLIC_GITEA_URL").ok().filter(|s| !s.trim().is_empty()),
            default_token: std::env::var("MARKPR_DEFAULT_TOKEN").ok().filter(|s| !s.trim().is_empty()),
            default_github_token: std::env::var("MARKPR_DEFAULT_GITHUB_TOKEN").ok().filter(|s| !s.trim().is_empty()),
            allow_custom_url: std::env::var("MARKPR_ALLOW_CUSTOM_URL")
                .map(|v| !matches!(v.to_lowercase().as_str(), "0" | "false" | "no"))
                .unwrap_or(true),
            tectonic_bin: std::env::var("MARKPR_TECTONIC_BIN").ok().filter(|s| !s.trim().is_empty()),
            tectonic_cache_dir: std::env::var("MARKPR_TECTONIC_CACHE_DIR").ok().filter(|s| !s.trim().is_empty()),
            tectonic_offline: std::env::var("MARKPR_TECTONIC_OFFLINE")
                .map(|v| matches!(v.to_lowercase().as_str(), "1" | "true" | "yes"))
                .unwrap_or(false),
            latex_work_dir: std::env::var("MARKPR_LATEX_WORK_DIR")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "/tmp/markpr-latex-cache".to_string()),
        }
    }
}

#[derive(Args, Debug, Clone)]
pub struct GiteaCliAuth {
    /// Forge provider: auto (detect from URL), gitea, or github
    #[arg(long, env = "MARKPR_PROVIDER", default_value = "auto")]
    pub provider: String,

    /// Gitea/Forgejo or GitHub base URL (defaults to https://github.com when --provider github)
    #[arg(long, alias = "url", env = "GITEA_URL")]
    pub gitea_url: Option<String>,

    /// Personal access token (falls back to GITHUB_TOKEN when targeting GitHub)
    #[arg(long, env = "GITEA_TOKEN")]
    pub token: Option<String>,

    /// Target repository in owner/repo format
    #[arg(long, short = 'r')]
    pub repo: String,
}

#[derive(Subcommand, Debug)]
pub enum ReviewCommands {
    /// List annotations / review comments for a PR or document path
    List {
        #[command(flatten)]
        auth: GiteaCliAuth,

        /// Pull request number
        #[arg(long)]
        pr: Option<u64>,

        /// Filter by document path
        #[arg(long)]
        path: Option<String>,

        /// Output raw JSON instead of Agent-friendly Markdown
        #[arg(long, default_value_t = false)]
        json: bool,
    },
    /// Post a reply comment on a PR or Issue
    Reply {
        #[command(flatten)]
        auth: GiteaCliAuth,

        /// Issue or PR number
        #[arg(long)]
        issue: u64,

        /// Comment body (Markdown)
        #[arg(long)]
        body: String,
    },
}

#[derive(Subcommand, Debug)]
pub enum PrCommands {
    /// Open a pull request in Gitea or GitHub
    Open {
        #[command(flatten)]
        auth: GiteaCliAuth,

        /// Head branch containing changes
        #[arg(long)]
        head: String,

        /// Target base branch
        #[arg(long, default_value = "main")]
        base: String,

        /// PR title
        #[arg(long)]
        title: String,

        /// PR description
        #[arg(long, default_value = "")]
        body: String,

        /// Open as a draft pull request
        #[arg(long, default_value_t = false)]
        draft: bool,
    },
}

#[derive(Clone, Debug)]
pub struct AppConfig {
    pub bind: String,
    pub default_gitea_url: Option<String>,
    pub public_gitea_url: Option<String>,
    pub default_token: Option<String>,
    pub default_github_token: Option<String>,
    pub allow_custom_url: bool,
    pub tectonic_bin: Option<String>,
    pub tectonic_cache_dir: Option<String>,
    pub tectonic_offline: bool,
    pub latex_work_dir: String,
}

impl From<ServeArgs> for AppConfig {
    fn from(args: ServeArgs) -> Self {
        Self {
            bind: args.bind,
            default_gitea_url: args
                .default_gitea_url
                .map(|s| s.trim_end_matches('/').to_string()),
            public_gitea_url: args
                .public_gitea_url
                .map(|s| s.trim_end_matches('/').to_string()),
            default_token: args.default_token.filter(|s| !s.trim().is_empty()),
            default_github_token: args.default_github_token.filter(|s| !s.trim().is_empty()),
            allow_custom_url: args.allow_custom_url,
            tectonic_bin: args.tectonic_bin.filter(|s| !s.trim().is_empty()),
            tectonic_cache_dir: args.tectonic_cache_dir.filter(|s| !s.trim().is_empty()),
            tectonic_offline: args.tectonic_offline,
            latex_work_dir: args.latex_work_dir,
        }
    }
}
