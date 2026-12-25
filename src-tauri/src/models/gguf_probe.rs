use std::{
    collections::HashMap,
    fs::File,
    io::{self, BufReader, Read, Seek, SeekFrom},
    path::Path,
};

use super::{
    error::{ModelError, ModelErrorCode},
    fs_utils::{ensure_regular_file, io_model_error},
    metadata::GgufModelSummary,
};

const GGUF_MAGIC: [u8; 4] = *b"GGUF";
const MAX_GGUF_KV_COUNT: u64 = 100_000;
const MAX_GGUF_STRING_LEN: u64 = 1024 * 1024;
const MAX_GGUF_ARRAY_LEN: u64 = 1_000_000;

enum GgufValue {
    U32(u32),
    U64(u64),
    String(String),
    Other,
}

fn read_exact<R: Read>(reader: &mut R, buf: &mut [u8]) -> Result<(), ModelError> {
    reader
        .read_exact(buf)
        .map_err(|error| io_model_error(ModelErrorCode::InvalidModel, "truncated GGUF header", &error))
}

fn read_u32_le<R: Read>(reader: &mut R) -> Result<u32, ModelError> {
    let mut buf = [0_u8; 4];
    read_exact(reader, &mut buf)?;
    Ok(u32::from_le_bytes(buf))
}

fn read_u64_le<R: Read>(reader: &mut R) -> Result<u64, ModelError> {
    let mut buf = [0_u8; 8];
    read_exact(reader, &mut buf)?;
    Ok(u64::from_le_bytes(buf))
}

fn read_string<R: Read>(reader: &mut R) -> Result<String, ModelError> {
    let len = read_u64_le(reader)?;
    if len > MAX_GGUF_STRING_LEN {
        return Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            "GGUF metadata string exceeds size limit",
        ));
    }
    let len_usize = usize::try_from(len).map_err(|_| {
        ModelError::new(ModelErrorCode::InvalidModel, "GGUF string length overflow")
    })?;
    let mut buf = vec![0_u8; len_usize];
    read_exact(reader, &mut buf)?;
    String::from_utf8(buf)
        .map_err(|_| ModelError::new(ModelErrorCode::InvalidModel, "GGUF string is not valid UTF-8"))
}

fn skip_bytes<R: Seek>(reader: &mut R, count: u64) -> Result<(), ModelError> {
    let offset = i64::try_from(count).map_err(|_| {
        ModelError::new(ModelErrorCode::InvalidModel, "GGUF skip offset overflow")
    })?;
    reader
        .seek(SeekFrom::Current(offset))
        .map(|_| ())
        .map_err(|error| io_model_error(ModelErrorCode::InvalidModel, "invalid GGUF seek", &error))
}

const fn fixed_scalar_size(value_type: u32) -> Option<u64> {
    match value_type {
        0 | 1 | 7 => Some(1), // UINT8, INT8, BOOL
        2 | 3 => Some(2),     // UINT16, INT16
        4..=6 => Some(4),     // UINT32, INT32, FLOAT32
        10..=12 => Some(8),   // UINT64, INT64, FLOAT64
        _ => None,
    }
}

fn skip_value<R: Read + Seek>(reader: &mut R, value_type: u32, depth: u8) -> Result<(), ModelError> {
    if depth > 4 {
        return Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            "GGUF metadata nesting too deep",
        ));
    }
    if let Some(size) = fixed_scalar_size(value_type) {
        return skip_bytes(reader, size);
    }
    match value_type {
        8 => {
            // STRING
            let len = read_u64_le(reader)?;
            skip_bytes(reader, len)
        }
        9 => {
            // ARRAY
            let elem_type = read_u32_le(reader)?;
            let count = read_u64_le(reader)?;
            if count > MAX_GGUF_ARRAY_LEN {
                return Err(ModelError::new(
                    ModelErrorCode::InvalidModel,
                    "GGUF metadata array exceeds size limit",
                ));
            }
            if let Some(elem_size) = fixed_scalar_size(elem_type) {
                let total = count.checked_mul(elem_size).ok_or_else(|| {
                    ModelError::new(ModelErrorCode::InvalidModel, "GGUF array size overflow")
                })?;
                return skip_bytes(reader, total);
            }
            for _ in 0..count {
                skip_value(reader, elem_type, depth + 1)?;
            }
            Ok(())
        }
        _ => Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            format!("unknown GGUF metadata value type: {value_type}"),
        )),
    }
}

fn read_needed_value<R: Read + Seek>(
    reader: &mut R,
    value_type: u32,
    capture: bool,
) -> Result<GgufValue, ModelError> {
    if !capture {
        skip_value(reader, value_type, 0)?;
        return Ok(GgufValue::Other);
    }
    match value_type {
        4 => Ok(GgufValue::U32(read_u32_le(reader)?)),
        10 => Ok(GgufValue::U64(read_u64_le(reader)?)),
        8 => Ok(GgufValue::String(read_string(reader)?)),
        _ => {
            skip_value(reader, value_type, 0)?;
            Ok(GgufValue::Other)
        }
    }
}

fn should_capture_key(key: &str) -> bool {
    key == "general.architecture"
        || key == "general.file_type"
        || key == "tokenizer.chat_template"
        || key.ends_with(".context_length")
        || key.ends_with(".embedding_length")
}

fn map_file_type_label(file_type: u32) -> String {
    match file_type {
        0 => "F32".into(),
        1 => "F16".into(),
        2 => "Q4_0".into(),
        3 => "Q4_1".into(),
        7 => "Q8_0".into(),
        8 => "Q5_0".into(),
        9 => "Q5_1".into(),
        10 => "Q2_K".into(),
        11 => "Q3_K_S".into(),
        12 => "Q3_K_M".into(),
        13 => "Q3_K_L".into(),
        14 => "Q4_K_S".into(),
        15 => "Q4_K_M".into(),
        16 => "Q5_K_S".into(),
        17 => "Q5_K_M".into(),
        18 => "Q6_K".into(),
        19 => "IQ2_XXS".into(),
        20 => "IQ2_XS".into(),
        21 => "Q2_K_S".into(),
        22 => "IQ3_XS".into(),
        23 => "IQ3_XXS".into(),
        24 => "IQ1_S".into(),
        25 => "IQ4_NL".into(),
        26 => "IQ3_S".into(),
        27 => "IQ3_M".into(),
        28 => "IQ2_S".into(),
        29 => "IQ2_M".into(),
        30 => "IQ4_XS".into(),
        31 => "IQ1_M".into(),
        32 => "BF16".into(),
        other => format!("file_type_{other}"),
    }
}

fn value_as_u32(value: &GgufValue) -> Option<u32> {
    match value {
        GgufValue::U32(v) => Some(*v),
        GgufValue::U64(v) => u32::try_from(*v).ok(),
        _ => None,
    }
}

/// Parses a GGUF v2/v3 header in constant memory without loading tensor weights.
///
/// # Errors
/// Returns `ModelError` if the file is missing, unreadable, or has an invalid GGUF header.
pub fn probe_gguf_header(path: &Path) -> Result<GgufModelSummary, ModelError> {
    ensure_regular_file(path)?;
    let file = File::open(path).map_err(|error| {
        let code = if error.kind() == io::ErrorKind::NotFound {
            ModelErrorCode::FileMissing
        } else {
            ModelErrorCode::InvalidModel
        };
        io_model_error(code, "failed to open GGUF file", &error)
    })?;
    let mut reader = BufReader::new(file);

    let mut magic = [0_u8; 4];
    read_exact(&mut reader, &mut magic)?;
    if magic != GGUF_MAGIC {
        return Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            "invalid GGUF magic header",
        ));
    }

    let version = read_u32_le(&mut reader)?;
    if version != 2 && version != 3 {
        return Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            format!("unsupported GGUF version: {version}"),
        ));
    }

    let _tensor_count = read_u64_le(&mut reader)?;
    let kv_count = read_u64_le(&mut reader)?;
    if kv_count > MAX_GGUF_KV_COUNT {
        return Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            format!("GGUF metadata kv count {kv_count} exceeds limit"),
        ));
    }

    let mut captured: HashMap<String, GgufValue> = HashMap::new();
    for _ in 0..kv_count {
        let key = read_string(&mut reader)?;
        let value_type = read_u32_le(&mut reader)?;
        let capture = should_capture_key(&key);
        let value = read_needed_value(&mut reader, value_type, capture)?;
        if capture {
            captured.insert(key, value);
        }
    }

    let architecture = match captured.get("general.architecture") {
        Some(GgufValue::String(arch)) if !arch.trim().is_empty() => Some(arch.clone()),
        _ => None,
    };
    let quantization = captured
        .get("general.file_type")
        .and_then(value_as_u32)
        .map(map_file_type_label);
    let context_length = architecture
        .as_deref()
        .and_then(|arch| captured.get(&format!("{arch}.context_length")))
        .and_then(value_as_u32);
    let embedding_length = architecture
        .as_deref()
        .and_then(|arch| captured.get(&format!("{arch}.embedding_length")))
        .and_then(value_as_u32);
    let has_chat_template = matches!(
        captured.get("tokenizer.chat_template"),
        Some(GgufValue::String(template)) if !template.trim().is_empty()
    );

    Ok(GgufModelSummary {
        architecture,
        quantization,
        context_length,
        embedding_length,
        has_chat_template,
    })
}
