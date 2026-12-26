use std::{
    borrow::Cow,
    sync::{Mutex, OnceLock},
};

use ort::{
    environment::Environment,
    ep::{self, ExecutionProvider as OrtExecutionProviderTrait, ExecutionProviderDispatch},
    session::{Session, SessionInputValue, SessionInputs},
    value::{DynValue, Outlet, Tensor, TensorElementType, ValueType},
};

use super::{
    engine::{
        ModelBackend, ResolvedModelFiles, TensorSession, TensorSessionOptions, TokenizerHandle,
    },
    error::{ModelError, ModelErrorCode},
    metadata::{ExecutionProvider, ModelCapability, ModelFormat, TensorDType, TensorSpec},
    packet::{TensorData, checked_tensor_byte_len},
    tokenizer_adapter::HfTokenizerHandle,
};

pub struct OrtBackend {
    environment: OnceLock<Result<Environment, String>>,
}

impl Default for OrtBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl OrtBackend {
    #[must_use]
    pub const fn new() -> Self {
        Self {
            environment: OnceLock::new(),
        }
    }

    fn environment(&self) -> Result<&Environment, ModelError> {
        let result = self.environment.get_or_init(|| {
            ort::init()
                .with_name("amll-ttml-tool")
                .build()
                .map_err(|error| error.to_string())
        });
        result.as_ref().map_err(|message| {
            ModelError::new(
                ModelErrorCode::UnsupportedPlatform,
                format!("ONNX Runtime initialization failed: {message}"),
            )
        })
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
        .map(|&dim| if dim < 0 { None } else { usize::try_from(dim).ok() })
        .collect();
    Some(TensorSpec {
        name: outlet.name().to_owned(),
        dtype,
        dims,
    })
}

fn available_hardware_providers() -> Vec<ExecutionProvider> {
    let mut providers = Vec::new();
    #[cfg(feature = "ort-cuda")]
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
                Some(ep::DirectML::default().build())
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
        ExecutionProvider::Cuda => {
            #[cfg(feature = "ort-cuda")]
            {
                Some(ep::CUDA::default().build())
            }
            #[cfg(not(feature = "ort-cuda"))]
            {
                None
            }
        }
        ExecutionProvider::Auto | ExecutionProvider::Vulkan => None,
    }
}

fn build_ep_chain(requested: Option<ExecutionProvider>) -> Vec<ExecutionProviderDispatch> {
    let mut chain = Vec::new();
    match requested.unwrap_or(ExecutionProvider::Auto) {
        ExecutionProvider::Auto => {
            for provider in available_hardware_providers() {
                if let Some(dispatch) = provider_dispatch(provider) {
                    chain.push(dispatch);
                }
            }
            chain.push(ep::CPU::default().build());
        }
        ExecutionProvider::Cpu => {
            chain.push(ep::CPU::default().build());
        }
        specific => {
            if let Some(dispatch) = provider_dispatch(specific) {
                chain.push(dispatch);
            }
            chain.push(ep::CPU::default().build());
        }
    }
    chain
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
}

impl TensorSession for OrtTensorSession {
    fn inputs(&self) -> &[TensorSpec] {
        &self.inputs
    }

    fn outputs(&self) -> &[TensorSpec] {
        &self.outputs
    }

    fn run(&self, inputs: Vec<TensorData>) -> Result<Vec<TensorData>, ModelError> {
        let mut named_inputs: Vec<(Cow<'_, str>, SessionInputValue<'_>)> =
            Vec::with_capacity(inputs.len());
        for tensor in &inputs {
            let value = tensor_data_to_ort_value(tensor)?;
            named_inputs.push((Cow::Borrowed(tensor.name.as_str()), value));
        }

        let mut session = self.session.lock().map_err(|_| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                "ONNX session mutex poisoned",
            )
        })?;
        let outputs = session
            .run(SessionInputs::<0>::ValueMap(named_inputs))
            .map_err(|error| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                format!("ONNX inference failed: {error}"),
            )
        })?;

        let mut results = Vec::with_capacity(outputs.len());
        for (name, value) in &outputs {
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

impl ModelBackend for OrtBackend {
    fn name(&self) -> &'static str {
        "ort"
    }

    fn supported_formats(&self) -> &'static [ModelFormat] {
        &[ModelFormat::Onnx]
    }

    fn supported_capabilities(&self) -> &'static [ModelCapability] {
        &[ModelCapability::Tensor, ModelCapability::Tokenizer]
    }

    fn supported_providers(&self) -> Vec<ExecutionProvider> {
        let mut providers = available_hardware_providers();
        providers.push(ExecutionProvider::Cpu);
        providers
    }

    fn open_tensor_session(
        &self,
        files: &ResolvedModelFiles,
        options: &TensorSessionOptions,
    ) -> Result<Box<dyn TensorSession>, ModelError> {
        let env = self.environment()?;
        let preferred = build_ep_chain(options.provider);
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

        Ok(Box::new(OrtTensorSession {
            session: Mutex::new(session),
            inputs,
            outputs,
            tokenizer,
        }))
    }
}
