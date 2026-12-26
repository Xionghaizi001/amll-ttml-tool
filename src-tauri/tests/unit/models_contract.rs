use super::error::ModelErrorCode;
use super::inference::{
    TextChatMessage, TextChatRole, TextGenerateMode, TextGenerateRequest, TextResponseFormat,
    TokenizeOptions,
};
use super::metadata::{ExecutionProvider, ModelCapability, ModelFormat, TensorDType};
use super::packet::{
    TENSOR_PACKET_ALIGNMENT, TENSOR_PACKET_FIXED_HEADER_BYTES, TENSOR_PACKET_MAGIC, TensorData,
    checked_tensor_byte_len, decode_tensor_packet, encode_tensor_packet,
};

#[test]
fn tokenizer_uses_the_same_default_for_omitted_and_empty_options() {
    let defaults = TokenizeOptions::default();
    assert!(defaults.add_special_tokens);
    assert_eq!(serde_json::from_str::<TokenizeOptions>("{}").unwrap(), defaults);
    let explicit = serde_json::from_str::<TokenizeOptions>(r#"{"addSpecialTokens":false}"#).unwrap();
    assert!(!explicit.add_special_tokens);
}

#[test]
fn tensor_packet_roundtrips_multiple_dtypes_and_alignments() {
    let f32_values: Vec<u8> = [1.5_f32, -2.25_f32]
        .into_iter()
        .flat_map(f32::to_le_bytes)
        .collect();
    let i64_values: Vec<u8> = [42_i64, -7_i64]
        .into_iter()
        .flat_map(i64::to_le_bytes)
        .collect();

    let tensors = vec![
        TensorData {
            name: "mask".into(),
            dtype: TensorDType::Bool,
            dims: vec![3],
            data: vec![1, 0, 1],
        },
        TensorData {
            name: "audio".into(),
            dtype: TensorDType::F32,
            dims: vec![1, 2],
            data: f32_values,
        },
        TensorData {
            name: "ids".into(),
            dtype: TensorDType::I64,
            dims: vec![2],
            data: i64_values,
        },
        TensorData {
            name: "empty".into(),
            dtype: TensorDType::U8,
            dims: vec![0, 4],
            data: vec![],
        },
        TensorData {
            name: "scalar".into(),
            dtype: TensorDType::I32,
            dims: vec![],
            data: 123_i32.to_le_bytes().to_vec(),
        },
    ];

    let encoded = encode_tensor_packet(&tensors).expect("encode should succeed");
    assert_eq!(&encoded[0..4], &TENSOR_PACKET_MAGIC);
    let header_len = u32::from_le_bytes([encoded[8], encoded[9], encoded[10], encoded[11]]) as usize;
    let payload_start = (TENSOR_PACKET_FIXED_HEADER_BYTES + header_len + TENSOR_PACKET_ALIGNMENT - 1)
        & !(TENSOR_PACKET_ALIGNMENT - 1);
    assert_eq!(payload_start % TENSOR_PACKET_ALIGNMENT, 0);

    let decoded = decode_tensor_packet(&encoded).expect("decode should succeed");
    assert_eq!(decoded, tensors);
}

#[test]
fn tensor_packet_matches_cross_language_golden_layout() {
    // Golden vector verified identically in tests/kernel/platform/ModelRuntime.test.ts.
    let tensors = vec![
        TensorData {
            name: "a".into(),
            dtype: TensorDType::U8,
            dims: vec![1],
            data: vec![0x7f],
        },
        TensorData {
            name: "b".into(),
            dtype: TensorDType::F32,
            dims: vec![1],
            data: 1.0_f32.to_le_bytes().to_vec(),
        },
    ];

    let encoded = encode_tensor_packet(&tensors).expect("encode golden vector");
    let expected_header =
        r#"{"tensors":[{"name":"a","dtype":"u8","dims":[1],"byteOffset":0,"byteLength":1},{"name":"b","dtype":"f32","dims":[1],"byteOffset":8,"byteLength":4}]}"#;
    let expected_header_bytes = expected_header.as_bytes();
    let header_end = 12 + expected_header_bytes.len();
    let payload_start = (header_end + 7) & !7;

    assert_eq!(&encoded[0..4], b"AMLT");
    assert_eq!(&encoded[4..6], &1_u16.to_le_bytes());
    assert_eq!(&encoded[6..8], &0_u16.to_le_bytes());
    assert_eq!(
        u32::from_le_bytes([encoded[8], encoded[9], encoded[10], encoded[11]]) as usize,
        expected_header_bytes.len()
    );
    assert_eq!(&encoded[12..header_end], expected_header_bytes);
    assert!(encoded[header_end..payload_start].iter().all(|&b| b == 0));
    assert_eq!(encoded[payload_start], 0x7f);
    assert!(encoded[payload_start + 1..payload_start + 8].iter().all(|&b| b == 0));
    assert_eq!(
        &encoded[payload_start + 8..payload_start + 12],
        &1.0_f32.to_le_bytes()
    );
    assert_eq!(encoded.len(), payload_start + 12);
}

#[test]
fn tensor_packet_checks_all_ranges_before_copying() {
    fn packet(ranges: &[(usize, usize)]) -> Vec<u8> {
        let tensors: Vec<_> = ranges
            .iter()
            .enumerate()
            .map(|(i, &(offset, len))| {
                serde_json::json!({
                    "name": i.to_string(), "dtype": "u8", "dims": [len],
                    "byteOffset": offset, "byteLength": len,
                })
            })
            .collect();
        let header = serde_json::to_vec(&serde_json::json!({ "tensors": tensors })).unwrap();
        let mut bytes = b"AMLT\x01\0\0\0".to_vec();
        bytes.extend_from_slice(&u32::try_from(header.len()).unwrap().to_le_bytes());
        bytes.extend(header);
        let payload_len = ranges
            .iter()
            .map(|(offset, len)| offset + len)
            .max()
            .unwrap();
        bytes.resize(bytes.len().next_multiple_of(8) + payload_len, 0);
        bytes
    }

    for offset in [0, 8] {
        let bytes = packet(&[(offset, 16), (0, 16)]);
        assert_eq!(
            decode_tensor_packet(&bytes).unwrap_err().code,
            ModelErrorCode::InvalidInput
        );
    }
    let bytes = packet(&[(16, 8), (8, 0), (0, 16)]);
    let tensors = decode_tensor_packet(&bytes).unwrap();
    assert_eq!(tensors[0].name, "0");
    assert_eq!(tensors[1].data, Vec::<u8>::new());
    let oversized = packet(&[(0, 2 * 1024 * 1024); 129]);
    assert_eq!(
        decode_tensor_packet(&oversized).unwrap_err().code,
        ModelErrorCode::PayloadTooLarge
    );
}

#[test]
fn tensor_packet_rejects_invalid_headers_and_bounds() {
    assert_eq!(
        decode_tensor_packet(b"short").unwrap_err().code,
        ModelErrorCode::InvalidInput
    );

    let valid = encode_tensor_packet(&[TensorData {
        name: "x".into(),
        dtype: TensorDType::F32,
        dims: vec![2],
        data: vec![0; 8],
    }])
    .unwrap();

    // Corrupt magic
    let mut bad_magic = valid.clone();
    bad_magic[0] = b'X';
    assert_eq!(
        decode_tensor_packet(&bad_magic).unwrap_err().code,
        ModelErrorCode::InvalidInput
    );

    // Corrupt version
    let mut bad_version = valid.clone();
    bad_version[4] = 2;
    assert_eq!(
        decode_tensor_packet(&bad_version).unwrap_err().code,
        ModelErrorCode::InvalidInput
    );

    // Non-zero flags
    let mut bad_flags = valid.clone();
    bad_flags[6] = 1;
    assert_eq!(
        decode_tensor_packet(&bad_flags).unwrap_err().code,
        ModelErrorCode::InvalidInput
    );

    // Truncated payload
    assert_eq!(
        decode_tensor_packet(&valid[..valid.len() - 1])
            .unwrap_err()
            .code,
        ModelErrorCode::InvalidInput
    );

    // Duplicate tensor names rejected on encode
    let duplicate = vec![
        TensorData {
            name: "dup".into(),
            dtype: TensorDType::U8,
            dims: vec![1],
            data: vec![1],
        },
        TensorData {
            name: "dup".into(),
            dtype: TensorDType::U8,
            dims: vec![1],
            data: vec![2],
        },
    ];
    assert_eq!(
        encode_tensor_packet(&duplicate).unwrap_err().code,
        ModelErrorCode::InvalidInput
    );

    // Dimension overflow
    assert_eq!(
        checked_tensor_byte_len(TensorDType::I64, &[usize::MAX, 2])
            .unwrap_err()
            .code,
        ModelErrorCode::InvalidInput
    );
}

#[test]
fn serde_wire_names_match_ts_contract() {
    assert_eq!(
        serde_json::to_string(&ModelFormat::Gguf).unwrap(),
        r#""gguf""#
    );
    assert_eq!(
        serde_json::to_string(&ModelCapability::TextGeneration).unwrap(),
        r#""text-generation""#
    );
    assert_eq!(
        serde_json::to_string(&ExecutionProvider::DirectMl).unwrap(),
        r#""directml""#
    );
    assert_eq!(
        serde_json::to_string(&ModelErrorCode::ContextOverflow).unwrap(),
        r#""context-overflow""#
    );

    let req = TextGenerateRequest {
        mode: TextGenerateMode::Chat {
            messages: vec![TextChatMessage {
                role: TextChatRole::User,
                content: "clean lyrics".into(),
            }],
        },
        max_tokens: Some(256),
        temperature: Some(0.2),
        top_p: None,
        top_k: None,
        repeat_penalty: None,
        seed: None,
        stop: None,
        response_format: Some(TextResponseFormat::JsonSchema {
            schema: serde_json::json!({ "type": "object" }),
            name: Some("cleaned_lyrics".into()),
        }),
    };
    let json = serde_json::to_value(&req).unwrap();
    assert_eq!(json["mode"]["kind"], "chat");
    assert_eq!(json["responseFormat"]["type"], "json_schema");
    assert_eq!(json["maxTokens"], 256);
}
