#![allow(dead_code)]

pub mod commands;
pub mod engine;
pub mod error;
pub mod fs_utils;
pub mod gguf_probe;
pub mod inference;
pub mod metadata;
pub mod packet;
pub mod probe;
pub mod registry;

#[cfg(test)]
#[path = "../../tests/unit/models_contract.rs"]
mod contract_tests;

#[cfg(test)]
#[path = "../../tests/unit/models_registry.rs"]
mod registry_tests;
