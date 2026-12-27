//! Signed flat runtime directories. No executable path comes from IPC or PATH.
use std::{
    collections::{BTreeMap, HashSet},
    fmt::Write,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use minisign_verify::{PublicKey, Signature};
use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{
    engine::ModelBackend,
    error::{ModelError, ModelErrorCode},
    fs_utils::{ensure_real_dir, ensure_regular_file, write_json_atomic},
    llama_backend::LlamaCppBackend,
    metadata::{ExecutionProvider, ModelCapability, ModelFormat},
    ort_backend::OrtBackend,
};

const MANIFEST: &str = "manifest.json";
const SIGNATURE: &str = "manifest.json.sig";
const INCOMPATIBLE: &str = "incompatible runtime package";
const INDEX: &str = "active.json";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Runtime {
    Ort,
    Llama,
}

impl Runtime {
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Ort => "ort",
            Self::Llama => "llama",
        }
    }

    pub(crate) const fn for_format(format: ModelFormat) -> Self {
        match format {
            ModelFormat::Onnx => Self::Ort,
            ModelFormat::Gguf => Self::Llama,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    runtime: Runtime,
    version: String,
    host_api: String,
    os: String,
    arch: String,
    providers: Vec<ExecutionProvider>,
    entry: String,
    dependencies: Vec<String>,
    files: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize, Default)]
struct Index {
    active: Option<String>,
    previous: Option<String>,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    NotInstalled,
    Incompatible,
    InitializationFailed,
    RestartRequired,
    Available,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    runtime: Runtime,
    version: Option<String>,
    previous_version: Option<String>,
    status: Status,
    capabilities: Vec<ModelCapability>,
    providers: Vec<ExecutionProvider>,
}

fn invalid(_: impl std::fmt::Debug) -> ModelError {
    ModelError::new(
        ModelErrorCode::InvalidModel,
        "invalid runtime package or signature",
    )
}

fn storage(error: &io::Error) -> ModelError {
    super::fs_utils::io_model_error(
        ModelErrorCode::InferenceFailed,
        "runtime storage unavailable",
        error,
    )
}

fn small_file(path: &Path) -> Result<Vec<u8>, ModelError> {
    if ensure_regular_file(path)?.len() > 1024 * 1024 {
        return Err(invalid(()));
    }
    fs::read(path).map_err(|e| storage(&e))
}

fn decode(bytes: &[u8]) -> Result<String, ModelError> {
    let encoded = std::str::from_utf8(bytes).map_err(invalid)?.trim();
    String::from_utf8(STANDARD.decode(encoded).map_err(invalid)?).map_err(invalid)
}

fn safe_name(name: &str) -> bool {
    name.as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        && !name.ends_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && !Path::new(name)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("gguf") || ext.eq_ignore_ascii_case("onnx"))
}

fn valid_version(version: &str) -> bool {
    version.len() <= 100 && Version::parse(version).is_ok()
}

fn hash(path: &Path) -> Result<String, ModelError> {
    let mut file = File::open(path).map_err(|e| storage(&e))?;
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 128 * 1024];
    loop {
        let n = file.read(&mut buffer).map_err(|e| storage(&e))?;
        if n == 0 {
            break;
        }
        digest.update(&buffer[..n]);
    }
    Ok(digest
        .finalize()
        .iter()
        .fold(String::new(), |mut result, byte| {
            let _ = write!(result, "{byte:02x}");
            result
        }))
}

#[derive(Clone)]
pub struct RuntimeStore {
    root: Option<PathBuf>,
    public_key: String,
}

impl RuntimeStore {
    pub(crate) fn new(root: Option<PathBuf>) -> Self {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap_or_default();
        Self {
            root,
            public_key: config["plugins"]["updater"]["pubkey"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        }
    }

    fn manifest(&self, path: &Path, runtime: Runtime) -> Result<Manifest, ModelError> {
        ensure_real_dir(path)?;
        let bytes = small_file(&path.join(MANIFEST))?;
        let signature =
            Signature::decode(&decode(&small_file(&path.join(SIGNATURE))?)?).map_err(invalid)?;
        PublicKey::decode(&decode(self.public_key.as_bytes())?)
            .map_err(invalid)?
            .verify(&bytes, &signature, true)
            .map_err(invalid)?;
        let manifest: Manifest = serde_json::from_slice(&bytes).map_err(invalid)?;
        let mut names = HashSet::from([MANIFEST.to_owned(), SIGNATURE.to_owned()]);
        if manifest.runtime != runtime
            || !valid_version(&manifest.version)
            || !manifest.files.contains_key(&manifest.entry)
            || !manifest.providers.contains(&ExecutionProvider::Cpu)
            || manifest.providers.contains(&ExecutionProvider::Auto)
            || manifest
                .dependencies
                .iter()
                .any(|dep| !manifest.files.contains_key(dep))
            || manifest
                .files
                .keys()
                .any(|name| !safe_name(name) || !names.insert(name.to_ascii_lowercase()))
        {
            return Err(invalid(()));
        }
        if manifest.os != std::env::consts::OS
            || manifest.arch != std::env::consts::ARCH
            || !VersionReq::parse(&manifest.host_api)
                .map_err(invalid)?
                .matches(&Version::new(1, 0, 0))
        {
            return Err(ModelError::new(
                ModelErrorCode::UnsupportedPlatform,
                INCOMPATIBLE,
            ));
        }
        Ok(manifest)
    }

    fn verify(&self, path: &Path, runtime: Runtime, version: &str) -> Result<Manifest, ModelError> {
        let manifest = self.manifest(path, runtime)?;
        // No undeclared sibling DLLs may participate in native dependency resolution.
        if manifest.version != version
            || fs::read_dir(path).map_err(|e| storage(&e))?.count() != manifest.files.len() + 2
        {
            return Err(invalid(()));
        }
        for (name, expected) in &manifest.files {
            let file = path.join(name);
            ensure_regular_file(&file)?;
            if hash(&file)? != *expected {
                return Err(invalid(()));
            }
        }
        Ok(manifest)
    }

    fn locked(&self, runtime: Runtime) -> Result<Directory, ModelError> {
        let root = self
            .root
            .as_ref()
            .ok_or_else(|| storage(&io::ErrorKind::NotFound.into()))?;
        fs::create_dir_all(root).map_err(|e| storage(&e))?;
        ensure_real_dir(root)?;
        let path = root.join(runtime.name());
        fs::create_dir_all(&path).map_err(|e| storage(&e))?;
        ensure_real_dir(&path)?;
        let lock = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(path.join(".lock"))
            .map_err(|e| storage(&e))?;
        lock.lock().map_err(|e| storage(&e))?;
        let index_path = path.join(INDEX);
        let index: Index = if index_path.try_exists().map_err(|e| storage(&e))? {
            serde_json::from_slice(&small_file(&index_path)?).map_err(invalid)?
        } else {
            Index::default()
        };
        if index
            .active
            .iter()
            .chain(&index.previous)
            .any(|v| !valid_version(v))
        {
            return Err(invalid(()));
        }
        Ok(Directory {
            path,
            index,
            _lock: lock,
        })
    }
}

struct Directory {
    path: PathBuf,
    index: Index,
    _lock: File,
}

impl Directory {
    fn version(&self, version: &str) -> PathBuf {
        self.path.join(format!("v-{version}"))
    }

    fn commit(&mut self, index: Index) -> Result<(), ModelError> {
        write_json_atomic(&self.path.join(INDEX), &index)?;
        self.index = index;
        self.collect();
        Ok(())
    }

    fn collect(&self) {
        let Ok(entries) = fs::read_dir(&self.path) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(version) = name.to_str().and_then(|n| n.strip_prefix("v-")) else {
                continue;
            };
            if !valid_version(version)
                || self.index.active.as_deref() == Some(version)
                || self.index.previous.as_deref() == Some(version)
                || ensure_real_dir(&entry.path()).is_err()
            {
                continue;
            }
            let signature = entry.path().join(SIGNATURE);
            if let Ok(file) = File::open(&signature) {
                if file.try_lock().is_err() {
                    continue;
                }
            } else if !matches!(signature.try_exists(), Ok(false)) {
                continue;
            }
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

// Shared lock survives session close while a worker is still using its slot.
// ORT retains native code until process exit, even after the last session.
static ORT_PIN: OnceLock<File> = OnceLock::new();

pub struct Loaded {
    pub backend: Arc<dyn ModelBackend>,
    pub lease: File,
    pub providers: Vec<ExecutionProvider>,
}

fn failure(error: &ModelError) -> Status {
    match error.message.as_str() {
        OrtBackend::RESTART => Status::RestartRequired,
        INCOMPATIBLE | OrtBackend::INCOMPATIBLE => Status::Incompatible,
        _ => Status::InitializationFailed,
    }
}

impl RuntimeStore {
    fn load(&self, dir: &Directory, runtime: Runtime, version: &str) -> Result<Loaded, ModelError> {
        let path = dir.version(version);
        let manifest = self.verify(&path, runtime, version)?;
        let lease = File::open(path.join(SIGNATURE)).map_err(|e| storage(&e))?;
        lease.lock_shared().map_err(|e| storage(&e))?;
        let entry = path.join(manifest.entry);
        let (backend, providers): (Arc<dyn ModelBackend>, _) = match runtime {
            Runtime::Ort => {
                let backend = OrtBackend::from_path(entry.clone());
                let probe = backend.probe();
                if OrtBackend::is_loaded(&entry) && ORT_PIN.get().is_none() {
                    let _ = ORT_PIN.set(lease.try_clone().map_err(|e| storage(&e))?);
                }
                (Arc::new(backend), probe?)
            }
            Runtime::Llama => {
                let backend = LlamaCppBackend::from_path(entry);
                let providers = backend.probe()?;
                (Arc::new(backend), providers)
            }
        };
        Ok(Loaded {
            backend,
            lease,
            providers,
        })
    }

    pub(crate) fn collect_unused(&self) {
        for runtime in [Runtime::Ort, Runtime::Llama] {
            if self
                .root
                .as_ref()
                .is_some_and(|root| root.join(runtime.name()).is_dir())
                && let Ok(dir) = self.locked(runtime)
            {
                dir.collect();
            }
        }
    }

    pub(crate) fn resolve(&self, runtime: Runtime) -> Result<Loaded, ModelError> {
        let dir = self.locked(runtime)?;
        let version = dir.index.active.as_deref().ok_or_else(|| {
            ModelError::new(ModelErrorCode::UnsupportedPlatform, "runtime not installed")
        })?;
        self.load(&dir, runtime, version)
    }

    pub(crate) fn status(&self, runtime: Runtime) -> RuntimeStatus {
        let mut result = RuntimeStatus {
            runtime,
            version: None,
            previous_version: None,
            status: Status::InitializationFailed,
            capabilities: Vec::new(),
            providers: Vec::new(),
        };
        let Ok(dir) = self.locked(runtime) else {
            return result;
        };
        dir.collect();
        result.previous_version.clone_from(&dir.index.previous);
        if let Some(version) = &dir.index.active {
            result.version = Some(version.clone());
            match self.load(&dir, runtime, version) {
                Ok(loaded) => {
                    result.status = Status::Available;
                    result.providers = loaded.providers;
                    result.capabilities = loaded.backend.supported_capabilities().to_vec();
                }
                Err(error) => result.status = failure(&error),
            }
        } else {
            result.status = Status::NotInstalled;
        }
        result
    }

    fn activate(
        &self,
        dir: &mut Directory,
        runtime: Runtime,
        version: String,
    ) -> Result<(), ModelError> {
        if let Err(error) = self.load(dir, runtime, &version)
            && failure(&error) != Status::RestartRequired
        {
            return Err(error);
        }
        if dir.index.active.as_ref() != Some(&version) {
            dir.commit(Index {
                active: Some(version),
                previous: dir.index.active.clone(),
            })?;
        }
        Ok(())
    }

    pub(crate) fn install(&self, runtime: Runtime, source: &Path) -> Result<(), ModelError> {
        let manifest = self.manifest(source, runtime)?;
        let mut dir = self.locked(runtime)?;
        dir.collect();
        let target = dir.version(&manifest.version);
        let temp = tempfile::tempdir_in(&dir.path).map_err(|e| storage(&e))?;
        for name in manifest
            .files
            .keys()
            .map(String::as_str)
            .chain([MANIFEST, SIGNATURE])
        {
            let file = source.join(name);
            ensure_regular_file(&file)?;
            fs::copy(file, temp.path().join(name)).map_err(|e| storage(&e))?;
        }
        if target.try_exists().map_err(|e| storage(&e))? {
            self.verify(temp.path(), runtime, &manifest.version)?;
            ensure_real_dir(&target)?;
            if small_file(&target.join(MANIFEST))? != small_file(&temp.path().join(MANIFEST))? {
                return Err(invalid(()));
            }
        } else {
            fs::rename(temp.path(), &target).map_err(|e| storage(&e))?;
        }
        let result = self.activate(&mut dir, runtime, manifest.version);
        if result.is_err() {
            dir.collect();
        }
        result
    }

    pub(crate) fn rollback(&self, runtime: Runtime) -> Result<(), ModelError> {
        let mut dir = self.locked(runtime)?;
        let previous = dir.index.previous.clone().ok_or_else(|| {
            ModelError::new(ModelErrorCode::InvalidInput, "no previous runtime version")
        })?;
        self.activate(&mut dir, runtime, previous)
    }

    pub(crate) fn uninstall(&self, runtime: Runtime) -> Result<(), ModelError> {
        self.locked(runtime)?.commit(Index::default())
    }
}

#[cfg(test)]
#[path = "../../tests/unit/models_packages.rs"]
mod tests;
