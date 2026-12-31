#![allow(dead_code)]

pub mod commands;
pub mod embedding_utils;
pub mod engine;
pub mod error;
pub mod fs_utils;
pub mod gguf_probe;
#[cfg(windows)]
mod gpu;
pub mod idle;
pub mod inference;
pub mod llama_backend;
pub mod metadata;
mod onnx_probe;
pub mod ort_backend;
pub mod packet;
pub mod probe;
pub mod registry;
pub mod runtime;
pub mod session_manager;
pub mod tokenizer_adapter;

#[cfg(test)]
#[path = "../../tests/unit/models_contract.rs"]
mod contract_tests;

#[cfg(test)]
#[path = "../../tests/unit/models_registry.rs"]
mod registry_tests;

#[cfg(test)]
#[path = "../../tests/unit/models_runtime.rs"]
mod runtime_tests;

#[cfg(test)]
#[path = "../../tests/unit/models_llm_embedding.rs"]
mod llm_embedding_tests;

#[cfg(test)]
#[path = "../../tests/unit/models_availability.rs"]
mod availability_tests;

#[cfg(test)]
#[path = "../../tests/unit/models_embedding_limits.rs"]
mod embedding_limit_tests;
