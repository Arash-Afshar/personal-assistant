use thiserror::Error;

#[derive(Debug, Error)]
#[error("{0}")]
pub struct AgentClientError(String);

impl AgentClientError {
    pub fn msg(s: impl Into<String>) -> Self {
        Self(s.into())
    }
}

impl From<reqwest::Error> for AgentClientError {
    fn from(err: reqwest::Error) -> Self {
        Self(format!("sidecar http: {err}"))
    }
}

impl From<std::io::Error> for AgentClientError {
    fn from(err: std::io::Error) -> Self {
        Self(format!("io: {err}"))
    }
}
