use std::path::Path;

use tokenizers::{DecodeOptions, EncodeOptions, Tokenizer};

use super::{
    engine::TokenizerHandle,
    error::{ModelError, ModelErrorCode},
    inference::{TokenizeOptions, TokenizeResult},
};

pub struct HfTokenizerHandle {
    tokenizer: Tokenizer,
}

impl HfTokenizerHandle {
    /// Loads a `HuggingFace` `tokenizer.json` file from disk.
    ///
    /// # Errors
    /// Returns `ModelErrorCode::InvalidModel` if the tokenizer file cannot be parsed.
    pub fn from_file(path: &Path) -> Result<Self, ModelError> {
        let tokenizer = tokenizers::from_file(path).map_err(|error| {
            ModelError::new(
                ModelErrorCode::InvalidModel,
                format!("failed to load tokenizer.json: {error}"),
            )
        })?;
        Ok(Self { tokenizer })
    }

    pub(super) fn encode_for_embedding(
        &self,
        text: &str,
        budget: usize,
    ) -> Result<TokenizeResult, ModelError> {
        self.encode_inner(text, TokenizeOptions::default(), Some(budget))
    }

    fn encode_inner(
        &self,
        text: &str,
        options: TokenizeOptions,
        embedding_budget: Option<usize>,
    ) -> Result<TokenizeResult, ModelError> {
        let encode_options =
            EncodeOptions::default().with_add_special_tokens(options.add_special_tokens);
        let encodings = self
            .tokenizer
            .encode(text, &encode_options)
            .wait()
            .map_err(|error| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("tokenizer encode failed: {error}"),
                )
            })?;
        let encoding = encodings.first().ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                "tokenizer returned no encoding",
            )
        })?;

        let raw_ids = encoding.ids();
        // Even an empty sequence occupies one padded position in an embedding batch.
        if embedding_budget.is_some_and(|limit| raw_ids.len().max(1) > limit) {
            return Err(ModelError::new(
                ModelErrorCode::ResourceLimit,
                "ONNX embedding sequence or request exceeds token budget",
            ));
        }
        let mut ids = Vec::with_capacity(raw_ids.len());
        let mut tokens = embedding_budget.is_none().then(|| Vec::with_capacity(raw_ids.len()));
        for &id in raw_ids {
            let signed = i32::try_from(id).map_err(|_| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("token id {id} exceeds i32 range"),
                )
            })?;
            ids.push(signed);
            if let Some(tokens) = &mut tokens {
                tokens.push(self.tokenizer.id_to_token(id).unwrap_or_default());
            }
        }

        let attention_mask = encoding
            .attention_mask()
            .map_or_else(|| vec![1_u8; ids.len()], <[u8]>::to_vec);

        Ok(TokenizeResult {
            ids,
            attention_mask,
            tokens,
        })
    }
}

impl TokenizerHandle for HfTokenizerHandle {
    fn encode(&self, text: &str, options: TokenizeOptions) -> Result<TokenizeResult, ModelError> {
        self.encode_inner(text, options, None)
    }

    fn decode(&self, ids: &[i32], skip_special_tokens: bool) -> Result<String, ModelError> {
        let mut unsigned_ids = Vec::with_capacity(ids.len());
        for &id in ids {
            let unsigned = u32::try_from(id).map_err(|_| {
                ModelError::new(
                    ModelErrorCode::InvalidInput,
                    format!("token id {id} must be non-negative"),
                )
            })?;
            unsigned_ids.push(unsigned);
        }

        let decode_options =
            DecodeOptions::default().with_skip_special_tokens(skip_special_tokens);
        self.tokenizer
            .decode(&unsigned_ids, &decode_options)
            .map_err(|error| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("tokenizer decode failed: {error}"),
                )
            })
    }
}
