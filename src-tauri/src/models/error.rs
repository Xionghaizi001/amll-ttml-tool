use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModelErrorCode {
    UnsupportedPlatform,
    PermissionDenied,
    ModelNotFound,
    SessionNotFound,
    FileMissing,
    InvalidModel,
    CapabilityMismatch,
    InvalidInput,
    ContextOverflow,
    PayloadTooLarge,
    ResourceLimit,
    Timeout,
    Cancelled,
    InferenceFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelError {
    pub code: ModelErrorCode,
    pub message: String,
}

impl ModelError {
    #[must_use]
    pub fn new(code: ModelErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for ModelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for ModelError {}
