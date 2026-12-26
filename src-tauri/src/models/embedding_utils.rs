use super::{
    error::{ModelError, ModelErrorCode},
    metadata::{MAX_TENSOR_PACKET_BYTES, TensorDType},
    packet::{TensorData, checked_tensor_byte_len},
};

pub const EMBEDDING_TENSOR_NAME: &str = "embeddings";

/// Normalizes a vector in-place to unit L2 norm. Zero-norm vectors remain unchanged.
pub fn l2_normalize_in_place(values: &mut [f32]) {
    let norm_sq: f32 = values.iter().map(|&v| v * v).sum();
    if norm_sq > 0.0 && norm_sq.is_finite() {
        let inv_norm = norm_sq.sqrt().recip();
        for value in values {
            *value *= inv_norm;
        }
    }
}

/// Validates, optionally L2-normalizes, and packs embedding vectors into a `[batch, dims]` `f32` tensor.
///
/// # Errors
/// Returns `ModelError` if vectors have inconsistent dimensions or unexpected zero width.
pub fn pack_embeddings_tensor(
    mut vectors: Vec<Vec<f32>>,
    expected_dims: usize,
    normalize: bool,
) -> Result<TensorData, ModelError> {
    let dims = vectors
        .first()
        .map_or(expected_dims, Vec::len);

    if !vectors.is_empty() && dims == 0 {
        return Err(ModelError::new(
            ModelErrorCode::InferenceFailed,
            "embedding backend returned zero-dimensional vectors",
        ));
    }

    if let Some(vector) = vectors.iter().find(|vector| vector.len() != dims) {
        return Err(ModelError::new(
            ModelErrorCode::InferenceFailed,
            format!("embedding vector dimension mismatch: expected {dims}, got {}", vector.len()),
        ));
    }
    let shape = vec![vectors.len(), dims];
    let byte_len = checked_tensor_byte_len(TensorDType::F32, &shape)?;
    if byte_len > MAX_TENSOR_PACKET_BYTES {
        return Err(ModelError::new(
            ModelErrorCode::PayloadTooLarge,
            "embedding data exceeds tensor packet limit",
        ));
    }
    let mut bytes = Vec::with_capacity(byte_len);
    for vector in &mut vectors {
        if normalize {
            l2_normalize_in_place(vector);
        }
        for &value in vector.iter() {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
    }

    Ok(TensorData {
        name: EMBEDDING_TENSOR_NAME.to_owned(),
        dtype: TensorDType::F32,
        dims: shape,
        data: bytes,
    })
}
