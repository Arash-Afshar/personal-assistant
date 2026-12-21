mod api;
mod config;
mod deliverables;
mod error;
mod pending_resume;
mod proxy;
mod reconcile;
mod routes;
mod state;
mod store;
mod voice;

use crate::config::Config;
use crate::state::{ensure_device_token, load_accepted_tokens, AppState};
use pa_agent_client::Sidecar;
use crate::store::Store;
use anyhow::Result;
use axum::http::{header, HeaderValue};
use axum::Router;
use std::net::SocketAddr;
use tower::ServiceBuilder;
use tower_http::set_header::SetResponseHeaderLayer;
use tracing_subscriber::EnvFilter;

/// CSP for the core PWA shell only (see fallback_service — not applied to /plugin/*).
// media-src must allow blob: — plugins may cache media as blob: object URLs.
const SHELL_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("pa_server=info".parse()?))
        .init();

    let config = Config::load()?;
    let store = Store::open(&config.db_path())?;
    let token = ensure_device_token(&config.token_path())?;
    let accepted = load_accepted_tokens(&config.state_dir, &token);
    let sidecar_token = ensure_device_token(&config.sidecar_token_path())?;
    let sidecar = Sidecar::new(&config.sidecar_url, sidecar_token);

    let state = AppState::new(config.clone(), store, sidecar, token, accepted);
    state.reload_plugins().await?;
    {
        let n = state.plugins.read().await.len();
        tracing::info!("discovered {n} plugins");
    }

    crate::reconcile::boot_reconcile(&state).await;
    {
        let state = state.clone();
        tokio::spawn(async move {
            crate::reconcile::reconcile_loop(state).await;
        });
    }

    // Same-origin PWA (shell + /api on one host). Do not advertise open CORS —
    // cross-origin pages must not be able to read API responses from a browser.
    let app = Router::new()
        .merge(api::router(state.clone()))
        .fallback_service(
            ServiceBuilder::new()
                .layer(SetResponseHeaderLayer::if_not_present(
                    header::CONTENT_SECURITY_POLICY,
                    HeaderValue::from_static(SHELL_CSP),
                ))
                // Shell assets must revalidate: without this, heuristic
                // caching can mix a new sw.js/app.mjs with stale cached
                // modules (e.g. after a rename) and blank the PWA.
                .layer(SetResponseHeaderLayer::if_not_present(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("private, no-cache"),
                ))
                .service(
                    tower_http::services::ServeDir::new(&config.web_dir)
                        .append_index_html_on_directories(true),
                ),
        );

    let addr: SocketAddr = format!("{}:{}", config.host, config.port).parse()?;
    tracing::info!("pa-server listening on http://{addr}");
    tracing::info!("device token at {}", config.token_path().display());
    tracing::info!("pair at http://{addr}/pair (localhost only)");

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}
