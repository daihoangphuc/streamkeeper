//! Structured error types for StreamKeeper Edge Worker.

use thiserror::Error;

/// Unified error type for edge worker operations.
#[derive(Debug, Error)]
pub enum EdgeError {
    /// Rejected untrusted session or job identifier (path traversal / injection defense).
    #[error("invalid identifier ({kind}): {value}")]
    InvalidIdentifier { kind: &'static str, value: String },

    /// Underlying filesystem or process I/O failure.
    #[error("I/O error during {context}: {source}")]
    Io {
        context: &'static str,
        #[source]
        source: std::io::Error,
    },

    /// HTTP transport or client construction failure.
    #[error("HTTP error during {context}: {source}")]
    Http {
        context: &'static str,
        #[source]
        source: reqwest::Error,
    },

    /// Master Control Plane returned a non-2xx status.
    #[error("master API rejected {endpoint} with HTTP {status}: {detail}")]
    MasterRejected {
        endpoint: &'static str,
        status: u16,
        detail: String,
    },

    /// Telegram/Master rate limit (HTTP 429) with retry delay in seconds.
    #[error("flood wait on {endpoint}: retry after {retry_after_secs:.1}s")]
    FloodWait {
        endpoint: &'static str,
        retry_after_secs: f64,
    },

    /// External FFmpeg / FFprobe process failed.
    #[error("ffmpeg process failed: {0}")]
    Ffmpeg(String),

    /// JSON serialization or deserialization failure.
    #[error("JSON error during {context}: {source}")]
    Json {
        context: &'static str,
        #[source]
        source: serde_json::Error,
    },

    /// Configuration validation failure.
    #[error("configuration error: {0}")]
    Config(String),
}

pub type Result<T> = std::result::Result<T, EdgeError>;
