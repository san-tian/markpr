mod anchor;
mod api;
mod assets;
mod cli;
mod config;
mod diff;
mod error;
mod gitea;
mod html;
mod latex;
mod markdown;

use clap::Parser;
use tower_http::catch_panic::CatchPanicLayer;
use tower_http::compression::CompressionLayer;
use tower_http::cors::{Any, CorsLayer};
use tower_http::trace::TraceLayer;
use tracing_subscriber::EnvFilter;

use crate::config::{AppConfig, Cli, Commands, ServeArgs};

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("markpr=info")),
        )
        .init();

    let cli = Cli::parse();

    let res = match cli.command {
        None => run_server(AppConfig::from(ServeArgs::default())).await,
        Some(Commands::Serve(args)) => run_server(AppConfig::from(args)).await,
        Some(Commands::Review { action }) => cli::run_review(action).await,
        Some(Commands::Pr { action }) => cli::run_pr(action).await,
    };

    if let Err(err) = res {
        eprintln!("error: {err}");
        std::process::exit(1);
    }
}

async fn run_server(config: AppConfig) -> error::Result<()> {
    let bind = config.bind.clone();
    let app = api::build_router(config)
        .layer(CatchPanicLayer::new())
        .layer(CompressionLayer::new())
        .layer(
            CorsLayer::new()
                .allow_origin(Any)
                .allow_methods(Any)
                .allow_headers(Any),
        )
        .layer(TraceLayer::new_for_http());

    let listener = tokio::net::TcpListener::bind(&bind)
        .await
        .map_err(|e| error::AppError::Internal(format!("Failed to bind {bind}: {e}")))?;

    tracing::info!("MarkPR listening on http://{bind}");
    axum::serve(listener, app)
        .await
        .map_err(|e| error::AppError::Internal(format!("Server error: {e}")))?;
    Ok(())
}
