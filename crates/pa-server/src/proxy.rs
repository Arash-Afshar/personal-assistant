//! Reverse-proxy plugin APIs to the optional plugin-api process (default :8792).

use crate::state::AppState;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::http::response::Builder as ResponseBuilder;
use axum::response::Response;
use futures::StreamExt;
use reqwest::redirect::Policy;
use std::sync::OnceLock;

/// Headers safe to forward to loopback plugin-api. Device `Authorization` /
/// cookies stay on pa-server — plugin-api never sees the pair token.
pub(crate) fn forward_request_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "accept" | "accept-language" | "content-type" | "if-range" | "range"
    )
}

/// Response headers safe to forward from an upstream HTTP plugin backend.
pub(crate) fn forward_plugin_response_header(name: &str) -> bool {
    let key = name.to_ascii_lowercase();
    if matches!(
        key.as_str(),
        "transfer-encoding" | "connection" | "content-length"
    ) {
        return false;
    }
    if matches!(
        key.as_str(),
        "set-cookie"
            | "set-cookie2"
            | "clear-site-data"
            // Server does not follow redirects; also strip client-side open redirects.
            | "location"
            | "refresh"
    ) {
        return false;
    }
    true
}

static UPSTREAM_PROXY_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

/// Reqwest client for plugin HTTP and plugin-api reverse proxies. Redirects are not
/// followed — the validated request URL is the only hop (see `docs/SECURITY.md`).
pub(crate) fn upstream_proxy_client() -> &'static reqwest::Client {
    UPSTREAM_PROXY_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(Policy::none())
            .build()
            .expect("upstream proxy reqwest client")
    })
}

/// Copy upstream response headers that are safe to forward to the browser.
pub(crate) fn apply_forward_plugin_response_headers(
    mut builder: ResponseBuilder,
    headers: &HeaderMap,
) -> ResponseBuilder {
    for (name, value) in headers.iter() {
        let key = name.as_str();
        if !forward_plugin_response_header(key) {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            header::HeaderName::try_from(key),
            header::HeaderValue::from_bytes(value.as_bytes()),
        ) {
            builder = builder.header(name, val);
        }
    }
    builder
}

pub(crate) fn attach_forward_request_headers(
    mut builder: reqwest::RequestBuilder,
    headers: &HeaderMap,
) -> reqwest::RequestBuilder {
    for (key, value) in filtered_forward_headers(headers) {
        builder = builder.header(key, value);
    }
    builder
}

fn filtered_forward_headers(headers: &HeaderMap) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (name, value) in headers.iter() {
        let key = name.as_str();
        if !forward_request_header(key) {
            continue;
        }
        if let Ok(v) = value.to_str() {
            out.push((key.to_string(), v.to_string()));
        }
    }
    out
}

pub async fn plugin_api_proxy(
    State(state): State<AppState>,
    req: Request,
) -> Result<Response, StatusCode> {
    let base = state.config.plugin_api_url.trim_end_matches('/');
    let path = req.uri().path();
    let query = req
        .uri()
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let url = format!("{base}{path}{query}");

    let method = req.method().clone();
    let headers = req.headers().clone();
    let body_bytes = axum::body::to_bytes(req.into_body(), crate::api::VOICE_BODY_LIMIT)
        .await
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;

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

    let upstream = builder.send().await.map_err(|err| {
        tracing::warn!("plugin-api proxy error: {err}");
        StatusCode::BAD_GATEWAY
    })?;

    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let response = apply_forward_plugin_response_headers(
        Response::builder().status(status),
        upstream.headers(),
    );

    let stream = upstream.bytes_stream().map(|chunk| {
        chunk
            .map(|b| b)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))
    });
    let body = Body::from_stream(stream);
    response.body(body).map_err(|_| StatusCode::BAD_GATEWAY)
}

#[cfg(test)]
mod tests {
    use super::{
        apply_forward_plugin_response_headers, filtered_forward_headers,
        forward_plugin_response_header, forward_request_header, upstream_proxy_client,
    };
    use axum::http::{header, HeaderMap, HeaderValue};
    use axum::response::Response;

    #[test]
    fn strips_auth_and_cookie_headers() {
        assert!(forward_request_header("content-type"));
        assert!(forward_request_header("Range"));
        assert!(!forward_request_header("authorization"));
        assert!(!forward_request_header("Cookie"));
        assert!(!forward_request_header("x-forwarded-for"));

        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer secret"));
        headers.insert(header::COOKIE, HeaderValue::from_static("pa_token=secret"));
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(header::RANGE, HeaderValue::from_static("bytes=0-1"));

        let forwarded = filtered_forward_headers(&headers);
        let keys: Vec<_> = forwarded.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(keys, vec!["content-type", "range"]);
        assert!(!forwarded.iter().any(|(_, v)| v.contains("secret")));
    }

    #[test]
    fn strips_upstream_cookies_and_clear_site_data() {
        assert!(!forward_plugin_response_header("Set-Cookie"));
        assert!(!forward_plugin_response_header("set-cookie2"));
        assert!(!forward_plugin_response_header("Clear-Site-Data"));
        assert!(!forward_plugin_response_header("Location"));
        assert!(!forward_plugin_response_header("Refresh"));
        assert!(forward_plugin_response_header("content-type"));
        assert!(forward_plugin_response_header("cache-control"));
        assert!(!forward_plugin_response_header("transfer-encoding"));
    }

    #[test]
    fn apply_forward_plugin_response_headers_strips_cookies() {
        let mut headers = HeaderMap::new();
        headers.insert(header::SET_COOKIE, HeaderValue::from_static("evil=1"));
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        let built = apply_forward_plugin_response_headers(Response::builder().status(200), &headers)
            .body(())
            .unwrap();
        assert!(!built.headers().contains_key(header::SET_COOKIE));
        assert_eq!(
            built.headers().get(header::CONTENT_TYPE).unwrap(),
            "application/json"
        );
    }

    #[tokio::test]
    async fn upstream_proxy_client_does_not_follow_redirects() {
        use axum::{routing::get, Router};

        let app = Router::new().route(
            "/hop",
            get(|| async {
                axum::response::Redirect::temporary("http://169.254.169.254/latest")
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = axum::serve(listener, app);
        let handle = tokio::spawn(async move {
            server.await.unwrap();
        });

        let url = format!("http://{addr}/hop");
        let res = upstream_proxy_client()
            .get(&url)
            .send()
            .await
            .expect("redirect hop must not be followed to metadata");
        assert!(
            res.status().is_redirection(),
            "expected redirect response, got {}",
            res.status()
        );
        handle.abort();
    }
}
