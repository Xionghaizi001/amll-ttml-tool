use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use super::error::{ModelError, ModelErrorCode};
use super::metadata::{
    MAX_TENSOR_HEADER_BYTES, MAX_TENSOR_PACKET_BYTES, MAX_TENSOR_RANK, MAX_TENSORS_PER_PACKET,
    TensorDType,
};

pub const TENSOR_PACKET_MAGIC: [u8; 4] = *b"AMLT";
pub const TENSOR_PACKET_VERSION: u16 = 1;
pub const TENSOR_PACKET_FIXED_HEADER_BYTES: usize = 12;
pub const TENSOR_PACKET_ALIGNMENT: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TensorData {
    pub name: String,
    pub dtype: TensorDType,
    pub dims: Vec<usize>,
    pub data: Vec<u8>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PacketHeader {
    tensors: Vec<PacketTensorEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PacketTensorEntry {
    name: String,
    dtype: TensorDType,
    dims: Vec<usize>,
    byte_offset: usize,
    byte_length: usize,
}

const fn align_up(offset: usize, alignment: usize) -> Option<usize> {
    let mask = alignment - 1;
    match offset.checked_add(mask) {
        Some(added) => Some(added & !mask),
        None => None,
    }
}

/// Computes the expected raw byte length for a tensor of `dtype` and `dims`.
///
/// # Errors
/// Returns `ModelErrorCode::InvalidInput` if rank exceeds `MAX_TENSOR_RANK` or
/// dimension multiplication overflows `usize`.
pub fn checked_tensor_byte_len(dtype: TensorDType, dims: &[usize]) -> Result<usize, ModelError> {
    if dims.len() > MAX_TENSOR_RANK {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!("tensor rank {} exceeds limit {MAX_TENSOR_RANK}", dims.len()),
        ));
    }
    let mut elements: usize = 1;
    for &dim in dims {
        elements = elements.checked_mul(dim).ok_or_else(|| {
            ModelError::new(ModelErrorCode::InvalidInput, "tensor dimensions overflow")
        })?;
    }
    elements.checked_mul(dtype.byte_size()).ok_or_else(|| {
        ModelError::new(ModelErrorCode::InvalidInput, "tensor byte length overflow")
    })
}

fn build_packet_entries(
    tensors: &[TensorData],
) -> Result<(Vec<PacketTensorEntry>, usize), ModelError> {
    if tensors.len() > MAX_TENSORS_PER_PACKET {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!(
                "tensor count {} exceeds limit {MAX_TENSORS_PER_PACKET}",
                tensors.len()
            ),
        ));
    }

    let mut seen_names = HashSet::with_capacity(tensors.len());
    let mut entries = Vec::with_capacity(tensors.len());
    let mut payload_cursor: usize = 0;

    for tensor in tensors {
        if tensor.name.trim().is_empty() {
            return Err(ModelError::new(
                ModelErrorCode::InvalidInput,
                "tensor name must not be empty",
            ));
        }
        if !seen_names.insert(tensor.name.as_str()) {
            return Err(ModelError::new(
                ModelErrorCode::InvalidInput,
                format!("duplicate tensor name: {}", tensor.name),
            ));
        }
        let expected_len = checked_tensor_byte_len(tensor.dtype, &tensor.dims)?;
        if tensor.data.len() != expected_len {
            return Err(ModelError::new(
                ModelErrorCode::InvalidInput,
                format!(
                    "tensor '{}' byte length {} does not match expected {}",
                    tensor.name,
                    tensor.data.len(),
                    expected_len
                ),
            ));
        }

        let aligned_offset = align_up(payload_cursor, TENSOR_PACKET_ALIGNMENT).ok_or_else(|| {
            ModelError::new(ModelErrorCode::PayloadTooLarge, "tensor payload overflow")
        })?;
        payload_cursor = aligned_offset
            .checked_add(tensor.data.len())
            .ok_or_else(|| {
                ModelError::new(ModelErrorCode::PayloadTooLarge, "tensor payload overflow")
            })?;

        entries.push(PacketTensorEntry {
            name: tensor.name.clone(),
            dtype: tensor.dtype,
            dims: tensor.dims.clone(),
            byte_offset: aligned_offset,
            byte_length: tensor.data.len(),
        });
    }

    Ok((entries, payload_cursor))
}

/// Encodes named tensors into the v1 binary `AMLT` packet format.
///
/// # Errors
/// Returns `ModelError` when tensor count, names, dimensions, byte lengths, or
/// total packet size violate the v1 contract.
pub fn encode_tensor_packet(tensors: &[TensorData]) -> Result<Vec<u8>, ModelError> {
    let (entries, payload_len) = build_packet_entries(tensors)?;
    let header_bytes = serde_json::to_vec(&PacketHeader { tensors: entries }).map_err(|error| {
        ModelError::new(
            ModelErrorCode::InvalidInput,
            format!("failed to serialize tensor header: {error}"),
        )
    })?;

    if header_bytes.len() > MAX_TENSOR_HEADER_BYTES {
        return Err(ModelError::new(
            ModelErrorCode::PayloadTooLarge,
            format!(
                "tensor header {} bytes exceeds limit {MAX_TENSOR_HEADER_BYTES}",
                header_bytes.len()
            ),
        ));
    }

    let header_end = TENSOR_PACKET_FIXED_HEADER_BYTES
        .checked_add(header_bytes.len())
        .ok_or_else(|| {
            ModelError::new(ModelErrorCode::PayloadTooLarge, "tensor header overflow")
        })?;
    let payload_start = align_up(header_end, TENSOR_PACKET_ALIGNMENT).ok_or_else(|| {
        ModelError::new(ModelErrorCode::PayloadTooLarge, "tensor packet overflow")
    })?;
    let total_bytes = payload_start.checked_add(payload_len).ok_or_else(|| {
        ModelError::new(ModelErrorCode::PayloadTooLarge, "tensor packet overflow")
    })?;
    if total_bytes > MAX_TENSOR_PACKET_BYTES {
        return Err(ModelError::new(
            ModelErrorCode::PayloadTooLarge,
            format!("tensor packet {total_bytes} bytes exceeds limit {MAX_TENSOR_PACKET_BYTES}"),
        ));
    }

    let header_len_u32 = u32::try_from(header_bytes.len()).map_err(|_| {
        ModelError::new(ModelErrorCode::PayloadTooLarge, "tensor header too large")
    })?;

    let mut packet = vec![0_u8; total_bytes];
    packet[0..4].copy_from_slice(&TENSOR_PACKET_MAGIC);
    packet[4..6].copy_from_slice(&TENSOR_PACKET_VERSION.to_le_bytes());
    packet[6..8].copy_from_slice(&0_u16.to_le_bytes());
    packet[8..12].copy_from_slice(&header_len_u32.to_le_bytes());
    packet[TENSOR_PACKET_FIXED_HEADER_BYTES..header_end].copy_from_slice(&header_bytes);

    let mut write_cursor = 0_usize;
    for tensor in tensors {
        let aligned = align_up(write_cursor, TENSOR_PACKET_ALIGNMENT).ok_or_else(|| {
            ModelError::new(ModelErrorCode::PayloadTooLarge, "tensor payload overflow")
        })?;
        let start = payload_start + aligned;
        let end = start + tensor.data.len();
        packet[start..end].copy_from_slice(&tensor.data);
        write_cursor = aligned + tensor.data.len();
    }

    Ok(packet)
}

fn parse_packet_framing(bytes: &[u8]) -> Result<(PacketHeader, &[u8]), ModelError> {
    if bytes.len() > MAX_TENSOR_PACKET_BYTES {
        return Err(ModelError::new(
            ModelErrorCode::PayloadTooLarge,
            format!(
                "tensor packet {} bytes exceeds limit {MAX_TENSOR_PACKET_BYTES}",
                bytes.len()
            ),
        ));
    }
    if bytes.len() < TENSOR_PACKET_FIXED_HEADER_BYTES {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "tensor packet is truncated",
        ));
    }
    if bytes[0..4] != TENSOR_PACKET_MAGIC {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "invalid tensor packet magic",
        ));
    }
    let version = u16::from_le_bytes([bytes[4], bytes[5]]);
    if version != TENSOR_PACKET_VERSION {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!("unsupported tensor packet version: {version}"),
        ));
    }
    let flags = u16::from_le_bytes([bytes[6], bytes[7]]);
    if flags != 0 {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!("unsupported tensor packet flags: {flags}"),
        ));
    }
    let header_len = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
    if header_len == 0 || header_len > MAX_TENSOR_HEADER_BYTES {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!("invalid tensor header length: {header_len}"),
        ));
    }
    let header_end = TENSOR_PACKET_FIXED_HEADER_BYTES
        .checked_add(header_len)
        .ok_or_else(|| {
            ModelError::new(ModelErrorCode::InvalidInput, "tensor header length overflow")
        })?;
    let payload_start = align_up(header_end, TENSOR_PACKET_ALIGNMENT).ok_or_else(|| {
        ModelError::new(ModelErrorCode::InvalidInput, "tensor payload start overflow")
    })?;
    if payload_start > bytes.len() {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "tensor header exceeds packet length",
        ));
    }
    if bytes[header_end..payload_start].iter().any(|&b| b != 0) {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "tensor header alignment padding must be zero",
        ));
    }

    let header: PacketHeader =
        serde_json::from_slice(&bytes[TENSOR_PACKET_FIXED_HEADER_BYTES..header_end]).map_err(
            |error| {
                ModelError::new(
                    ModelErrorCode::InvalidInput,
                    format!("invalid tensor packet header json: {error}"),
                )
            },
        )?;
    Ok((header, &bytes[payload_start..]))
}

fn validate_tensor_entry<'a>(
    entry: &'a PacketTensorEntry,
    payload_len: usize,
    seen_names: &mut HashSet<&'a str>,
) -> Result<usize, ModelError> {
    if entry.name.trim().is_empty() {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "tensor name must not be empty",
        ));
    }
    if !seen_names.insert(entry.name.as_str()) {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!("duplicate tensor name: {}", entry.name),
        ));
    }
    if !entry.byte_offset.is_multiple_of(TENSOR_PACKET_ALIGNMENT) {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!(
                "tensor '{}' byteOffset {} is not {TENSOR_PACKET_ALIGNMENT}-byte aligned",
                entry.name, entry.byte_offset
            ),
        ));
    }
    let expected_len = checked_tensor_byte_len(entry.dtype, &entry.dims)?;
    if entry.byte_length != expected_len {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!(
                "tensor '{}' byteLength {} does not match expected {}",
                entry.name, entry.byte_length, expected_len
            ),
        ));
    }
    let end = entry
        .byte_offset
        .checked_add(entry.byte_length)
        .ok_or_else(|| ModelError::new(ModelErrorCode::InvalidInput, "tensor slice overflow"))?;
    if end > payload_len {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!("tensor '{}' slice exceeds payload bounds", entry.name),
        ));
    }

    Ok(end)
}

/// Decodes a v1 binary `AMLT` packet into validated named tensors.
///
/// # Errors
/// Returns `ModelError` on magic/version/flag mismatch, malformed header,
/// alignment violations, duplicate names, overlapping or out-of-bounds slices,
/// or excessive decoded size.
pub fn decode_tensor_packet(bytes: &[u8]) -> Result<Vec<TensorData>, ModelError> {
    let (header, payload) = parse_packet_framing(bytes)?;
    if header.tensors.len() > MAX_TENSORS_PER_PACKET {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!(
                "tensor count {} exceeds limit {MAX_TENSORS_PER_PACKET}",
                header.tensors.len()
            ),
        ));
    }

    let mut seen_names = HashSet::with_capacity(header.tensors.len());
    let mut total = 0_usize;
    let mut ranges = Vec::with_capacity(header.tensors.len());
    for entry in &header.tensors {
        let end = validate_tensor_entry(entry, payload.len(), &mut seen_names)?;
        if entry.byte_length > MAX_TENSOR_PACKET_BYTES - total {
            return Err(ModelError::new(
                ModelErrorCode::PayloadTooLarge,
                "decoded tensor data exceeds packet limit",
            ));
        }
        total += entry.byte_length;
        if entry.byte_length > 0 {
            ranges.push((entry.byte_offset, end));
        }
    }
    ranges.sort_unstable();
    if ranges.windows(2).any(|pair| pair[0].1 > pair[1].0) {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "tensor payload slices overlap",
        ));
    }

    Ok(header
        .tensors
        .into_iter()
        .map(|entry| TensorData {
            name: entry.name,
            dtype: entry.dtype,
            dims: entry.dims,
            data: payload[entry.byte_offset..entry.byte_offset + entry.byte_length].to_vec(),
        })
        .collect())
}
