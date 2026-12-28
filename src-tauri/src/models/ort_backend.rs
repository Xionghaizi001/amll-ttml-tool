use std::{
    borrow::Cow,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

use ort::{
    environment::Environment,
    ep::{self, ExecutionProvider as OrtExecutionProviderTrait, ExecutionProviderDispatch},
    session::{RunOptions, Session, SessionInputValue, SessionInputs},
    value::{DynValue, Outlet, Tensor, TensorElementType, ValueType},
};

use super::{
    embedding_utils::pack_embeddings_tensor,
    engine::{
        EmbeddingSession, EmbeddingSessionOptions, ModelBackend, ResolvedModelFiles, TensorSession,
        TensorSessionOptions, TokenizerHandle,
    },
    error::{ModelError, ModelErrorCode},
    inference::{EmbedRequest, TokenizeResult},
    metadata::{ExecutionProvider, ModelCapability, ModelFormat, TensorDType, TensorSpec},
    packet::{TensorData, checked_tensor_byte_len},
    session_manager::RequestCancellation,
    tokenizer_adapter::HfTokenizerHandle,
};

// ort caches the first library and allows only one environment per process.
// Serialize the first load, including any dependencies that stay resident.
static LOADED_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
static ENVIRONMENT: OnceLock<Result<Environment, ModelError>> = OnceLock::new();
static PROVIDERS: OnceLock<Vec<ExecutionProvider>> = OnceLock::new();

pub struct OrtBackend {
    path: PathBuf,
}

impl OrtBackend {
    pub const RESTART: &str = "ONNX Runtime restart required";
    pub const INCOMPATIBLE: &str = "incompatible ONNX Runtime version";

    #[must_use]
    pub(crate) const fn from_path(path: PathBuf) -> Self {
        Self { path }
    }

    pub(crate) fn is_loaded(path: &Path) -> bool {
        LOADED_PATH.lock().is_ok_and(|p| p.as_deref() == Some(path))
    }

    fn environment(&self) -> Result<&'static Environment, ModelError> {
        let failed = || {
            ModelError::new(
                ModelErrorCode::UnsupportedPlatform,
                "ONNX Runtime initialization failed",
            )
        };
        if !self.path.is_absolute() {
            return Err(failed());
        }
        let mut loaded = LOADED_PATH.lock().map_err(|_| failed())?;
        if loaded.as_ref().is_some_and(|path| path != &self.path) {
            return Err(ModelError::new(
                ModelErrorCode::UnsupportedPlatform,
                Self::RESTART,
            ));
        }
        if let Some(result) = ENVIRONMENT.get() {
            return result.as_ref().map_err(Clone::clone);
        }
        // The host rejects unsigned siblings before calling this backend.
        #[cfg(windows)]
        if loaded.is_none() {
            // A clean Windows installation need not have the MSVC redistributable.
            // Load signed app-local dependencies in import order without changing PATH.
            for name in [
                "vcruntime140.dll",
                "vcruntime140_1.dll",
                "msvcp140.dll",
                "msvcp140_1.dll",
                "DirectML.dll",
            ] {
                let library = self.path.with_file_name(name);
                if library.is_file() && ort::util::preload_dylib(library).is_ok() {
                    *loaded = Some(self.path.clone());
                }
            }
        }
        let builder = ort::init_from(&self.path).map_err(|error| match error {
            ort::LoadDynamicError::BadVersion { .. } => {
                ModelError::new(ModelErrorCode::UnsupportedPlatform, Self::INCOMPATIBLE)
            }
            _ => failed(),
        })?;
        *loaded = Some(self.path.clone());
        let result = ENVIRONMENT.get_or_init(|| {
            if let Some(dir) = self.path.parent() {
                for name in ep::cuda::CUDA_DYLIBS.iter().chain(ep::cuda::CUDNN_DYLIBS) {
                    let library = dir.join(name);
                    if library.is_file() {
                        let _ = ort::util::preload_dylib(library);
                    }
                }
            }
            builder
                .with_name("amll-ttml-tool")
                .build()
                .map_err(|_| failed())
        });
        drop(loaded);
        result.as_ref().map_err(Clone::clone)
    }

    pub(crate) fn probe(&self) -> Result<Vec<ExecutionProvider>, ModelError> {
        let env = self.environment()?;
        // ORT's is_available only checks build flags. Require registration.
        Ok(PROVIDERS
            .get_or_init(|| {
                let mut providers = available_hardware_providers();
                providers.retain(|&provider| {
                    provider_dispatch(provider).is_some_and(|ep| {
                        Session::builder(env)
                            .is_ok_and(|mut builder| ep.register(&mut builder).is_ok())
                    })
                });
                providers.push(ExecutionProvider::Cpu);
                providers
            })
            .clone())
    }
}

fn map_ort_dtype(ty: TensorElementType) -> Result<TensorDType, ModelError> {
    match ty {
        TensorElementType::Float32 => Ok(TensorDType::F32),
        TensorElementType::Float16 => Ok(TensorDType::F16),
        TensorElementType::Int64 => Ok(TensorDType::I64),
        TensorElementType::Int32 => Ok(TensorDType::I32),
        TensorElementType::Uint8 => Ok(TensorDType::U8),
        TensorElementType::Bool => Ok(TensorDType::Bool),
        other => Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            format!("unsupported ONNX tensor element type: {other:?}"),
        )),
    }
}

fn outlet_to_tensor_spec(outlet: &Outlet) -> Option<TensorSpec> {
    let ValueType::Tensor { ty, shape, .. } = outlet.dtype() else {
        return None;
    };
    let dtype = map_ort_dtype(*ty).ok()?;
    let dims = shape
        .iter()
        .map(|&dim| {
            if dim < 0 {
                None
            } else {
                usize::try_from(dim).ok()
            }
        })
        .collect();
    Some(TensorSpec {
        name: outlet.name().to_owned(),
        dtype,
        dims,
    })
}

fn available_hardware_providers() -> Vec<ExecutionProvider> {
    let mut providers = Vec::new();
    if ep::CUDA::is_available().unwrap_or(false) {
        providers.push(ExecutionProvider::Cuda);
    }
    #[cfg(target_os = "windows")]
    if ep::DirectML::is_available().unwrap_or(false) {
        providers.push(ExecutionProvider::DirectMl);
    }
    #[cfg(target_os = "macos")]
    if ep::CoreML::is_available().unwrap_or(false) {
        providers.push(ExecutionProvider::CoreMl);
    }
    providers
}

fn provider_dispatch(provider: ExecutionProvider) -> Option<ExecutionProviderDispatch> {
    match provider {
        ExecutionProvider::Cpu => Some(ep::CPU::default().build()),
        ExecutionProvider::DirectMl => {
            #[cfg(target_os = "windows")]
            {
                Some(
                    ep::DirectML::default()
                        .with_performance_preference(
                            ep::directml::PerformancePreference::HighPerformance,
                        )
                        .build(),
                )
            }
            #[cfg(not(target_os = "windows"))]
            {
                None
            }
        }
        ExecutionProvider::CoreMl => {
            #[cfg(target_os = "macos")]
            {
                Some(ep::CoreML::default().build())
            }
            #[cfg(not(target_os = "macos"))]
            {
                None
            }
        }
        ExecutionProvider::Cuda => Some(ep::CUDA::default().build()),
        ExecutionProvider::Auto | ExecutionProvider::Vulkan => None,
    }
}

fn commit_ort_session(
    env: &Environment,
    files: &ResolvedModelFiles,
    options: &TensorSessionOptions,
    providers: Vec<ExecutionProviderDispatch>,
) -> Result<Session, ort::Error> {
    let mut builder = Session::builder(env)?;
    if let Some(intra) = options.intra_threads.filter(|&n| n > 0) {
        builder = builder.with_intra_threads(intra)?;
    }
    if let Some(inter) = options.inter_threads.filter(|&n| n > 0) {
        builder = builder.with_inter_threads(inter)?;
    }
    builder = builder.with_execution_providers(providers)?;
    builder.commit_from_file(&files.entry_path)
}

fn tensor_data_to_ort_value(tensor: &TensorData) -> Result<SessionInputValue<'static>, ModelError> {
    let expected = checked_tensor_byte_len(tensor.dtype, &tensor.dims)?;
    if tensor.data.len() != expected {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            format!(
                "tensor '{}' byte length {} does not match expected {}",
                tensor.name,
                tensor.data.len(),
                expected
            ),
        ));
    }

    let shape: Vec<i64> = tensor
        .dims
        .iter()
        .map(|&dim| {
            i64::try_from(dim).map_err(|_| {
                ModelError::new(
                    ModelErrorCode::InvalidInput,
                    format!("tensor '{}' dimension {dim} exceeds i64", tensor.name),
                )
            })
        })
        .collect::<Result<_, _>>()?;

    let dyn_value = match tensor.dtype {
        TensorDType::F32 => {
            let values: Vec<f32> = tensor
                .data
                .as_chunks::<4>()
                .0
                .iter()
                .copied()
                .map(f32::from_le_bytes)
                .collect();
            Tensor::from_array((shape, values))
                .map_err(|error| map_ort_input_error(&tensor.name, &error))?
                .into_dyn()
        }
        TensorDType::F16 => {
            let values: Vec<half::f16> = tensor
                .data
                .as_chunks::<2>()
                .0
                .iter()
                .copied()
                .map(half::f16::from_le_bytes)
                .collect();
            Tensor::from_array((shape, values))
                .map_err(|error| map_ort_input_error(&tensor.name, &error))?
                .into_dyn()
        }
        TensorDType::I64 => {
            let values: Vec<i64> = tensor
                .data
                .as_chunks::<8>()
                .0
                .iter()
                .copied()
                .map(i64::from_le_bytes)
                .collect();
            Tensor::from_array((shape, values))
                .map_err(|error| map_ort_input_error(&tensor.name, &error))?
                .into_dyn()
        }
        TensorDType::I32 => {
            let values: Vec<i32> = tensor
                .data
                .as_chunks::<4>()
                .0
                .iter()
                .copied()
                .map(i32::from_le_bytes)
                .collect();
            Tensor::from_array((shape, values))
                .map_err(|error| map_ort_input_error(&tensor.name, &error))?
                .into_dyn()
        }
        TensorDType::U8 => Tensor::from_array((shape, tensor.data.clone()))
            .map_err(|error| map_ort_input_error(&tensor.name, &error))?
            .into_dyn(),
        TensorDType::Bool => {
            let values: Vec<bool> = tensor.data.iter().map(|&b| b != 0).collect();
            Tensor::from_array((shape, values))
                .map_err(|error| map_ort_input_error(&tensor.name, &error))?
                .into_dyn()
        }
    };

    Ok(SessionInputValue::from(dyn_value))
}

fn map_ort_input_error(name: &str, error: &ort::Error) -> ModelError {
    ModelError::new(
        ModelErrorCode::InvalidInput,
        format!("failed to construct ONNX tensor '{name}': {error}"),
    )
}

fn extract_shape_usize(shape: &ort::value::Shape, name: &str) -> Result<Vec<usize>, ModelError> {
    shape
        .iter()
        .map(|&dim| {
            usize::try_from(dim).map_err(|_| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("output tensor '{name}' has negative dimension {dim}"),
                )
            })
        })
        .collect()
}

fn ort_value_to_tensor_data(name: &str, value: &DynValue) -> Result<TensorData, ModelError> {
    let ValueType::Tensor { ty, .. } = value.dtype() else {
        return Err(ModelError::new(
            ModelErrorCode::InferenceFailed,
            format!("output '{name}' is not a tensor"),
        ));
    };
    let dtype = map_ort_dtype(*ty)?;
    let (dims, data) = match dtype {
        TensorDType::F32 => {
            let (shape, slice) = value.try_extract_tensor::<f32>().map_err(|error| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("failed to extract f32 output '{name}': {error}"),
                )
            })?;
            let dims = extract_shape_usize(shape, name)?;
            let mut bytes = Vec::with_capacity(slice.len() * 4);
            for &val in slice {
                bytes.extend_from_slice(&val.to_le_bytes());
            }
            (dims, bytes)
        }
        TensorDType::F16 => {
            let (shape, slice) = value.try_extract_tensor::<half::f16>().map_err(|error| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("failed to extract f16 output '{name}': {error}"),
                )
            })?;
            let dims = extract_shape_usize(shape, name)?;
            let mut bytes = Vec::with_capacity(slice.len() * 2);
            for &val in slice {
                bytes.extend_from_slice(&val.to_le_bytes());
            }
            (dims, bytes)
        }
        TensorDType::I64 => {
            let (shape, slice) = value.try_extract_tensor::<i64>().map_err(|error| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("failed to extract i64 output '{name}': {error}"),
                )
            })?;
            let dims = extract_shape_usize(shape, name)?;
            let mut bytes = Vec::with_capacity(slice.len() * 8);
            for &val in slice {
                bytes.extend_from_slice(&val.to_le_bytes());
            }
            (dims, bytes)
        }
        TensorDType::I32 => {
            let (shape, slice) = value.try_extract_tensor::<i32>().map_err(|error| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("failed to extract i32 output '{name}': {error}"),
                )
            })?;
            let dims = extract_shape_usize(shape, name)?;
            let mut bytes = Vec::with_capacity(slice.len() * 4);
            for &val in slice {
                bytes.extend_from_slice(&val.to_le_bytes());
            }
            (dims, bytes)
        }
        TensorDType::U8 => {
            let (shape, slice) = value.try_extract_tensor::<u8>().map_err(|error| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("failed to extract u8 output '{name}': {error}"),
                )
            })?;
            let dims = extract_shape_usize(shape, name)?;
            (dims, slice.to_vec())
        }
        TensorDType::Bool => {
            let (shape, slice) = value.try_extract_tensor::<bool>().map_err(|error| {
                ModelError::new(
                    ModelErrorCode::InferenceFailed,
                    format!("failed to extract bool output '{name}': {error}"),
                )
            })?;
            let dims = extract_shape_usize(shape, name)?;
            let bytes = slice.iter().map(|&flag| u8::from(flag)).collect();
            (dims, bytes)
        }
    };

    Ok(TensorData {
        name: name.to_owned(),
        dtype,
        dims,
        data,
    })
}

pub struct OrtTensorSession {
    session: Mutex<Session>,
    inputs: Vec<TensorSpec>,
    outputs: Vec<TensorSpec>,
    tokenizer: Option<HfTokenizerHandle>,
    embedding_output: Option<String>,
}

impl TensorSession for OrtTensorSession {
    fn inputs(&self) -> &[TensorSpec] {
        &self.inputs
    }

    fn outputs(&self) -> &[TensorSpec] {
        &self.outputs
    }

    fn run(&self, inputs: Vec<TensorData>) -> Result<Vec<TensorData>, ModelError> {
        self.run_cancellable(inputs, &RequestCancellation::default())
    }

    fn run_cancellable(
        &self,
        inputs: Vec<TensorData>,
        cancel: &RequestCancellation,
    ) -> Result<Vec<TensorData>, ModelError> {
        let mut named_inputs: Vec<(Cow<'_, str>, SessionInputValue<'_>)> =
            Vec::with_capacity(inputs.len());
        for tensor in &inputs {
            cancel.check()?;
            let value = tensor_data_to_ort_value(tensor)?;
            named_inputs.push((Cow::Borrowed(tensor.name.as_str()), value));
        }

        let mut session = self.session.lock().map_err(|_| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                "ONNX session mutex poisoned",
            )
        })?;
        cancel.check()?;
        let options = Arc::new(RunOptions::new().map_err(|error| {
            ModelError::new(ModelErrorCode::InferenceFailed, error.to_string())
        })?);
        let active = Arc::clone(&options);
        cancel.set_terminator(move || {
            let _ = active.terminate();
        })?;
        let outputs =
            session.run_with_options(SessionInputs::<0>::ValueMap(named_inputs), &options);
        cancel.check()?;
        let outputs = outputs.map_err(|error| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                format!("ONNX inference failed: {error}"),
            )
        })?;

        let mut results = Vec::with_capacity(outputs.len());
        for (name, value) in &outputs {
            cancel.check()?;
            if let Some(selected) = &self.embedding_output {
                if name != selected.as_str() {
                    continue;
                }
                // Dynamic dimensions are only known after ORT runs. Bound the copy as well.
                if let ValueType::Tensor { shape, .. } = value.dtype() {
                    let dims = extract_shape_usize(shape, name)?;
                    if checked_tensor_byte_len(TensorDType::F32, &dims)? > MAX_EMBEDDING_BYTES {
                        return Err(embedding_limit("ONNX embedding output exceeds 64 MiB"));
                    }
                }
            }
            results.push(ort_value_to_tensor_data(name, &value)?);
        }
        drop(outputs);
        drop(session);
        Ok(results)
    }

    fn tokenizer(&self) -> Option<&dyn TokenizerHandle> {
        self.tokenizer
            .as_ref()
            .map(|handle| handle as &dyn TokenizerHandle)
    }
}

fn build_int_input_tensor(
    name: &str,
    dtype: TensorDType,
    batch: usize,
    seq_len: usize,
    values: &[i64],
) -> Result<TensorData, ModelError> {
    match dtype {
        TensorDType::I64 => {
            let mut bytes = Vec::with_capacity(values.len() * 8);
            for &v in values {
                bytes.extend_from_slice(&v.to_le_bytes());
            }
            Ok(TensorData {
                name: name.to_owned(),
                dtype: TensorDType::I64,
                dims: vec![batch, seq_len],
                data: bytes,
            })
        }
        TensorDType::I32 => {
            let mut bytes = Vec::with_capacity(values.len() * 4);
            for &v in values {
                let narrowed = i32::try_from(v).map_err(|_| {
                    ModelError::new(
                        ModelErrorCode::InvalidInput,
                        format!("input '{name}' value {v} exceeds i32 range"),
                    )
                })?;
                bytes.extend_from_slice(&narrowed.to_le_bytes());
            }
            Ok(TensorData {
                name: name.to_owned(),
                dtype: TensorDType::I32,
                dims: vec![batch, seq_len],
                data: bytes,
            })
        }
        other => Err(ModelError::new(
            ModelErrorCode::InvalidModel,
            format!("ONNX embedding input '{name}' has unsupported integer dtype {other:?}"),
        )),
    }
}

fn select_embedding_output_spec(outputs: &[TensorSpec]) -> Result<&TensorSpec, ModelError> {
    const PREFERRED_NAMES: &[&str] = &[
        "sentence_embedding",
        "pooler_output",
        "embeddings",
        "last_hidden_state",
        "token_embeddings",
    ];

    for preferred in PREFERRED_NAMES {
        if let Some(spec) = outputs.iter().find(|spec| {
            spec.name.eq_ignore_ascii_case(preferred)
                && spec.dtype == TensorDType::F32
                && matches!(spec.dims.len(), 2 | 3)
        }) {
            return Ok(spec);
        }
    }

    outputs
        .iter()
        .find(|spec| spec.dtype == TensorDType::F32 && matches!(spec.dims.len(), 2 | 3))
        .ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::InvalidModel,
                "ONNX embedding model must have a rank-2 or rank-3 f32 output tensor",
            )
        })
}

fn pool_embedding_output(
    tensor: &TensorData,
    batch: usize,
    seq_len: usize,
    attention_mask: &[i64],
) -> Result<Vec<Vec<f32>>, ModelError> {
    if tensor.dtype != TensorDType::F32 {
        return Err(ModelError::new(
            ModelErrorCode::InferenceFailed,
            format!("expected f32 embedding output, got {:?}", tensor.dtype),
        ));
    }
    let floats: Vec<f32> = tensor
        .data
        .as_chunks::<4>()
        .0
        .iter()
        .copied()
        .map(f32::from_le_bytes)
        .collect();

    match tensor.dims.as_slice() {
        [out_batch, hidden] if *out_batch == batch && *hidden > 0 => {
            let mut vectors = Vec::with_capacity(batch);
            for b in 0..batch {
                let start = b * hidden;
                vectors.push(floats[start..start + hidden].to_vec());
            }
            Ok(vectors)
        }
        [out_batch, out_seq, hidden]
            if *out_batch == batch && *out_seq == seq_len && *hidden > 0 =>
        {
            let mut vectors = Vec::with_capacity(batch);
            for b in 0..batch {
                let mut acc = vec![0.0_f32; *hidden];
                let mut mask_sum = 0.0_f32;
                for t in 0..seq_len {
                    let mask_val = if attention_mask[b * seq_len + t] > 0 {
                        1.0_f32
                    } else {
                        0.0_f32
                    };
                    if mask_val > 0.0 {
                        mask_sum += mask_val;
                        let offset = (b * seq_len + t) * hidden;
                        for d in 0..*hidden {
                            acc[d] += floats[offset + d];
                        }
                    }
                }
                let denom = if mask_sum > 0.0 { mask_sum } else { 1.0_f32 };
                for value in &mut acc {
                    *value /= denom;
                }
                vectors.push(acc);
            }
            Ok(vectors)
        }
        other => Err(ModelError::new(
            ModelErrorCode::InferenceFailed,
            format!(
                "unexpected ONNX embedding output shape {other:?} for batch={batch}, seq_len={seq_len}"
            ),
        )),
    }
}

const MAX_EMBEDDING_BYTES: usize = 64 * 1024 * 1024;
const MAX_PADDED_TOKENS: usize = 8192;

fn embedding_limit(message: &str) -> ModelError {
    ModelError::new(ModelErrorCode::ResourceLimit, message)
}

// Bound both the final packed result and the temporary [batch, sequence, hidden]
// tensor. A zero width is used only while probing a dynamic output with one text.
pub(super) fn embedding_token_budget(
    texts: &[String],
    dimensions: usize,
    per_token: bool,
) -> Result<usize, ModelError> {
    if texts.len() > 4096 {
        return Err(embedding_limit("ONNX embedding request exceeds 4096 texts"));
    }
    let mut remaining = 4 * 1024 * 1024;
    for text in texts {
        if text.len() > 64 * 1024 || text.len() > remaining {
            return Err(embedding_limit(
                "ONNX embedding input exceeds 64 KiB per text or 4 MiB per request",
            ));
        }
        remaining -= text.len();
    }
    let max_rows = MAX_EMBEDDING_BYTES / size_of::<f32>() / dimensions.max(1);
    if texts.len() > max_rows {
        return Err(embedding_limit("ONNX embedding result exceeds 64 MiB"));
    }
    Ok(if per_token {
        MAX_PADDED_TOKENS.min(max_rows)
    } else {
        MAX_PADDED_TOKENS
    })
}

pub struct OrtEmbeddingSession {
    tensor_session: OrtTensorSession,
    tokenizer: HfTokenizerHandle,
    input_ids_spec: (String, TensorDType),
    attention_mask_spec: Option<(String, TensorDType)>,
    token_type_ids_spec: Option<(String, TensorDType)>,
    per_token: bool,
    dimensions: usize,
}

impl OrtEmbeddingSession {
    fn compute_vectors(
        &self,
        texts: &[String],
        cancel: &RequestCancellation,
    ) -> Result<Vec<Vec<f32>>, ModelError> {
        let budget = embedding_token_budget(texts, self.dimensions, self.per_token)?;
        let mut vectors = Vec::with_capacity(texts.len());
        let mut encoded = Vec::new();
        let mut max_len: usize = 1;
        let mut remaining = 262_144;
        for text in texts {
            cancel.check()?;
            let tokens = self
                .tokenizer
                .encode_for_embedding(text, budget.min(remaining))?;
            let len = tokens.ids.len().max(1);
            remaining -= len;
            if encoded.len() >= budget / max_len.max(len) {
                vectors.extend(self.compute_batch(&encoded, max_len, cancel)?);
                encoded.clear();
                max_len = 1;
            }
            max_len = max_len.max(len);
            encoded.push(tokens);
        }
        if !encoded.is_empty() {
            vectors.extend(self.compute_batch(&encoded, max_len, cancel)?);
        }
        Ok(vectors)
    }

    fn compute_batch(
        &self,
        encoded: &[TokenizeResult],
        max_len: usize,
        cancel: &RequestCancellation,
    ) -> Result<Vec<Vec<f32>>, ModelError> {
        cancel.check()?;
        let batch = encoded.len();
        let total = batch
            .checked_mul(max_len)
            .filter(|&n| n <= MAX_PADDED_TOKENS)
            .ok_or_else(|| embedding_limit("ONNX padded embedding batch exceeds token budget"))?;
        let mut input_ids = vec![0_i64; total];
        let mut attention_mask = vec![0_i64; total];

        for (b, item) in encoded.iter().enumerate() {
            let row_offset = b * max_len;
            for (t, &id) in item.ids.iter().enumerate() {
                input_ids[row_offset + t] = i64::from(id);
                attention_mask[row_offset + t] =
                    i64::from(item.attention_mask.get(t).copied().unwrap_or(1));
            }
        }

        let mut inputs = Vec::with_capacity(3);
        inputs.push(build_int_input_tensor(
            &self.input_ids_spec.0,
            self.input_ids_spec.1,
            batch,
            max_len,
            &input_ids,
        )?);
        if let Some((name, dtype)) = &self.attention_mask_spec {
            inputs.push(build_int_input_tensor(
                name,
                *dtype,
                batch,
                max_len,
                &attention_mask,
            )?);
        }
        if let Some((name, dtype)) = &self.token_type_ids_spec {
            let zeros = vec![0_i64; total];
            inputs.push(build_int_input_tensor(
                name, *dtype, batch, max_len, &zeros,
            )?);
        }

        let outputs = self.tensor_session.run_cancellable(inputs, cancel)?;
        let selected = outputs.first().ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                "ONNX embedding model produced no outputs",
            )
        })?;
        if self.dimensions != 0 && selected.dims.last() != Some(&self.dimensions) {
            return Err(ModelError::new(
                ModelErrorCode::InferenceFailed,
                "ONNX embedding width differs from session dimensions",
            ));
        }

        pool_embedding_output(selected, batch, max_len, &attention_mask)
    }
}

impl EmbeddingSession for OrtEmbeddingSession {
    fn dimensions(&self) -> usize {
        self.dimensions
    }

    fn embed(&self, request: &EmbedRequest) -> Result<TensorData, ModelError> {
        self.embed_cancellable(request, &RequestCancellation::default())
    }

    fn embed_cancellable(
        &self,
        request: &EmbedRequest,
        cancel: &RequestCancellation,
    ) -> Result<TensorData, ModelError> {
        cancel.check()?;
        if request.texts.is_empty() {
            return pack_embeddings_tensor(Vec::new(), self.dimensions, request.normalize);
        }
        let vectors = self.compute_vectors(&request.texts, cancel)?;
        pack_embeddings_tensor(vectors, self.dimensions, request.normalize)
    }
}

impl ModelBackend for OrtBackend {
    fn name(&self) -> &'static str {
        "ort"
    }

    fn is_available(&self) -> bool {
        self.environment().is_ok()
    }

    fn supported_formats(&self) -> &'static [ModelFormat] {
        &[ModelFormat::Onnx]
    }

    fn supported_capabilities(&self) -> &'static [ModelCapability] {
        &[
            ModelCapability::Tensor,
            ModelCapability::Tokenizer,
            ModelCapability::Embedding,
        ]
    }

    fn supported_providers(&self) -> Vec<ExecutionProvider> {
        self.probe().unwrap_or_default()
    }

    fn open_tensor_session(
        &self,
        files: &ResolvedModelFiles,
        options: &TensorSessionOptions,
    ) -> Result<Box<dyn TensorSession>, ModelError> {
        let session = self.open_raw_tensor_session(files, options)?;
        Ok(Box::new(session))
    }

    fn open_embedding_session(
        &self,
        files: &ResolvedModelFiles,
        options: &EmbeddingSessionOptions,
    ) -> Result<Box<dyn EmbeddingSession>, ModelError> {
        if files.tokenizer_path.is_none() {
            return Err(ModelError::new(
                ModelErrorCode::InvalidModel,
                "ONNX embedding model requires a companion tokenizer.json file",
            ));
        }

        let tensor_opts = TensorSessionOptions {
            provider: options.provider,
            intra_threads: options.threads,
            inter_threads: None,
        };
        let mut tensor_session = self.open_raw_tensor_session(files, &tensor_opts)?;
        let tokenizer = tensor_session.tokenizer.take().ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::InvalidModel,
                "ONNX embedding tokenizer unavailable",
            )
        })?;

        let input_ids_spec = tensor_session
            .inputs
            .iter()
            .find(|spec| spec.name.eq_ignore_ascii_case("input_ids"))
            .or_else(|| {
                tensor_session
                    .inputs
                    .iter()
                    .find(|spec| matches!(spec.dtype, TensorDType::I64 | TensorDType::I32))
            })
            .map(|spec| (spec.name.clone(), spec.dtype))
            .ok_or_else(|| {
                ModelError::new(
                    ModelErrorCode::InvalidModel,
                    "ONNX embedding model is missing an integer input_ids tensor",
                )
            })?;

        let attention_mask_spec = tensor_session
            .inputs
            .iter()
            .find(|spec| spec.name.eq_ignore_ascii_case("attention_mask"))
            .map(|spec| (spec.name.clone(), spec.dtype));

        let token_type_ids_spec = tensor_session
            .inputs
            .iter()
            .find(|spec| spec.name.eq_ignore_ascii_case("token_type_ids"))
            .map(|spec| (spec.name.clone(), spec.dtype));

        let output_spec = select_embedding_output_spec(&tensor_session.outputs)?;
        tensor_session.embedding_output = Some(output_spec.name.clone());
        let per_token = output_spec.dims.len() == 3;
        let static_dims = output_spec.dims.last().copied().flatten().unwrap_or(0);

        let mut embedding_session = OrtEmbeddingSession {
            tensor_session,
            tokenizer,
            input_ids_spec,
            attention_mask_spec,
            token_type_ids_spec,
            per_token,
            dimensions: static_dims,
        };

        if embedding_session.dimensions == 0 {
            let probed = embedding_session
                .compute_vectors(&[String::from(" ")], &RequestCancellation::default())?;
            embedding_session.dimensions = probed.first().map_or(0, Vec::len);
        }

        Ok(Box::new(embedding_session))
    }
}

impl OrtBackend {
    fn open_raw_tensor_session(
        &self,
        files: &ResolvedModelFiles,
        options: &TensorSessionOptions,
    ) -> Result<OrtTensorSession, ModelError> {
        let env = self.environment()?;
        let requested = options.provider.unwrap_or(ExecutionProvider::Auto);
        let preferred = self
            .probe()?
            .into_iter()
            .filter(|&provider| {
                requested == ExecutionProvider::Auto
                    || requested == provider
                    || provider == ExecutionProvider::Cpu
            })
            .filter_map(provider_dispatch)
            .collect();
        let session = match commit_ort_session(env, files, options, preferred) {
            Ok(session) => session,
            Err(first_error) => {
                if options.provider == Some(ExecutionProvider::Cpu) {
                    return Err(ModelError::new(
                        ModelErrorCode::InvalidModel,
                        format!("failed to load ONNX model: {first_error}"),
                    ));
                }
                log::warn!(
                    "ONNX session init with preferred execution provider failed ({first_error}); falling back to CPU"
                );
                commit_ort_session(env, files, options, vec![ep::CPU::default().build()]).map_err(
                    |cpu_error| {
                        ModelError::new(
                            ModelErrorCode::InvalidModel,
                            format!("failed to load ONNX model on CPU fallback: {cpu_error}"),
                        )
                    },
                )?
            }
        };

        let inputs: Vec<TensorSpec> = session
            .inputs()
            .iter()
            .filter_map(outlet_to_tensor_spec)
            .collect();
        let outputs: Vec<TensorSpec> = session
            .outputs()
            .iter()
            .filter_map(outlet_to_tensor_spec)
            .collect();
        let tokenizer = files
            .tokenizer_path
            .as_deref()
            .map(HfTokenizerHandle::from_file)
            .transpose()?;

        Ok(OrtTensorSession {
            session: Mutex::new(session),
            inputs,
            outputs,
            tokenizer,
            embedding_output: None,
        })
    }
}
