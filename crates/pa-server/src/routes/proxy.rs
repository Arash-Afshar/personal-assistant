//! Reverse proxies: plugin API (`:8792`) and plugin HTTP backends.

pub use crate::proxy::plugin_api_proxy;
use crate::proxy::{
    apply_forward_plugin_response_headers, attach_forward_request_headers,
    upstream_proxy_client,
};

use crate::error::ApiError;
use crate::state::AppState;
use axum::body::Body;
use axum::extract::Request;
use axum::http::StatusCode;
use axum::response::Response;
use futures::StreamExt;

/// Reverse-proxy a plugin's HTTP backend (`backend.kind = "http"`) to its
/// upstream URL. The remaining path + query are forwarded; safe request
/// headers (Range, Accept, Content-Type) pass through so video seeking works.
pub async fn plugin_http_proxy(
    state: AppState,
    plugin_id: String,
    path: String,
    req: Request,
) -> Result<Response, ApiError> {
    let plugins = state.plugins.read().await;
    let backend = plugins.iter().find(|p| p.manifest.id == plugin_id).and_then(|p| {
        p.http_upstream().map(|u| {
            (
                u.trim_end_matches('/').to_string(),
                p.manifest.backend.allow_private,
            )
        })
    });
    drop(plugins);

    let (upstream, allow_private) = backend
        .ok_or_else(|| ApiError::bad_gateway("plugin has no http backend url"))?;

    let url = pa_plugin_api::build_http_proxy_url(
        &upstream,
        &path,
        req.uri().query(),
        allow_private,
    )
    .map_err(|msg| {
        tracing::warn!("plugin http proxy rejected url for {plugin_id}: {msg}");
        if msg.contains('@') {
            ApiError::bad(msg)
        } else {
            ApiError::bad_gateway(msg)
        }
    })?;

    let method = req.method().clone();
    let headers = req.headers().clone();
    let body_bytes = axum::body::to_bytes(req.into_body(), crate::api::VOICE_BODY_LIMIT)
        .await
        .map_err(|_| ApiError::payload_too_large("request too large"))?;

    let client = upstream_proxy_client();
    let mut builder = attach_forward_request_headers(
        client.request(
            reqwest::Method::from_bytes(method.as_str().as_bytes())
                .unwrap_or(reqwest::Method::GET),
            &url,
        ),
        &headers,
    );
    if !body_bytes.is_empty() {
        builder = builder.body(body_bytes.to_vec());
    }

    let upstream_res = builder.send().await.map_err(|err| {
        tracing::warn!("plugin http proxy error for {plugin_id}: {err}");
        ApiError::bad_gateway(format!("upstream error: {err}"))
    })?;

    let status = StatusCode::from_u16(upstream_res.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);
    let response = apply_forward_plugin_response_headers(
        Response::builder().status(status),
        upstream_res.headers(),
    );
    let stream = upstream_res.bytes_stream().map(|chunk| {
        chunk
            .map(|b| b)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))
    });
    let body = Body::from_stream(stream);
    response
        .body(body)
        .map_err(|_| ApiError::bad_gateway("failed to build response"))
}

