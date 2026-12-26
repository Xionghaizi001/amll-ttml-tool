use super::{error::ModelErrorCode, ort_backend::embedding_token_budget};

#[test]
fn embedding_limits_bound_text_before_tokenization() {
    let full = vec!["x".repeat(64 * 1024); 64];
    assert!(embedding_token_budget(&full, 768, true).is_ok());
    for texts in [
        vec![String::new(); 4097],
        vec!["x".repeat(64 * 1024 + 1)],
        vec!["x".repeat(64 * 1024); 65],
    ] {
        assert_eq!(
            embedding_token_budget(&texts, 768, true).unwrap_err().code,
            ModelErrorCode::ResourceLimit
        );
    }
}

#[test]
fn embedding_limits_bound_padded_tokens_and_hidden_states_without_overflow() {
    let texts = [String::from("a"), String::from("b")];
    assert_eq!(embedding_token_budget(&texts, 0, true).unwrap(), 8192);
    assert_eq!(embedding_token_budget(&texts, 4096, false).unwrap(), 8192);
    assert_eq!(embedding_token_budget(&texts, 4096, true).unwrap(), 4096);
    for width in [8 * 1024 * 1024 + 1, usize::MAX] {
        assert_eq!(
            embedding_token_budget(&texts, width, false)
                .unwrap_err()
                .code,
            ModelErrorCode::ResourceLimit
        );
    }
}
