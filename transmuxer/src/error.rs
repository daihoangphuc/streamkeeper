//! Typed error hierarchy for `streamkeeper-transmuxer`.

use thiserror::Error;

/// Exit code signaling an unsupported codec/container/encryption so the parent
/// supervisor can transparently fall back to FFmpeg without blacklisting the URL.
pub const EXIT_CODE_UNSUPPORTED: i32 = 42;

#[derive(Debug, Error)]
pub enum TransmuxError {
    #[error("unsupported media format or codec: {0}")]
    Unsupported(String),

    #[error("invalid argument: {0}")]
    InvalidArgument(String),

    #[error("http error: {0}")]
    Http(String),

    #[error("stream timed out waiting for data")]
    Timeout,

    #[error("invalid or corrupt media stream: {0}")]
    Parse(String),

    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
}

impl TransmuxError {
    #[must_use]
    pub fn is_unsupported(&self) -> bool {
        matches!(self, Self::Unsupported(_))
    }

    #[must_use]
    pub fn exit_code(&self) -> i32 {
        if self.is_unsupported() {
            EXIT_CODE_UNSUPPORTED
        } else {
            1
        }
    }

    #[must_use]
    pub fn reason_code(&self) -> &'static str {
        match self {
            Self::Unsupported(_) => "unsupported",
            Self::Timeout => "timeout",
            Self::InvalidArgument(_) => "invalid_argument",
            Self::Http(_) => "http_error",
            Self::Parse(_) => "parse_error",
            Self::Io(_) => "io_error",
        }
    }
}

pub type Result<T> = std::result::Result<T, TransmuxError>;
