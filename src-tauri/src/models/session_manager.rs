use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, MutexGuard, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use serde::Serialize;
use tokio::sync::Notify;

use super::{
    engine::{
        EmbeddingSession, EmbeddingSessionOptions, ModelBackend, ResolvedModelFiles, TensorSession,
        TensorSessionOptions, TextGenerationSession, TextSessionOptions,
    },
    error::{ModelError, ModelErrorCode},
    fs_utils::now_ms,
    metadata::{
        DEFAULT_IDLE_UNLOAD_MS, DEFAULT_MAX_TENSOR_SESSIONS, DEFAULT_MAX_TEXT_SESSIONS,
        ExecutionProvider, ModelCapability, ModelFormat, RuntimeInfo, TensorSpec,
    },
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionBudget {
    pub max_tensor_sessions: usize,
    pub max_text_sessions: usize,
    pub max_embedding_sessions: usize,
    pub idle_unload_ms: u64,
}

impl Default for SessionBudget {
    fn default() -> Self {
        Self {
            max_tensor_sessions: DEFAULT_MAX_TENSOR_SESSIONS,
            max_text_sessions: DEFAULT_MAX_TEXT_SESSIONS,
            max_embedding_sessions: DEFAULT_MAX_TENSOR_SESSIONS,
            idle_unload_ms: DEFAULT_IDLE_UNLOAD_MS,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SessionKind {
    Tensor,
    TextGeneration,
    Embedding,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedTensorSession {
    pub session_id: String,
    pub model_id: String,
    pub inputs: Vec<TensorSpec>,
    pub outputs: Vec<TensorSpec>,
    pub has_tokenizer: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedTextSession {
    pub session_id: String,
    pub model_id: String,
    pub context_length: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedEmbeddingSession {
    pub session_id: String,
    pub model_id: String,
    pub dimensions: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionSummary {
    pub session_id: String,
    pub model_id: String,
    pub owner: String,
    pub kind: SessionKind,
    pub in_flight: usize,
    pub created_at_ms: u64,
    pub last_used_ms: u64,
}

#[derive(Clone)]
enum SessionHandle {
    Tensor(Arc<dyn TensorSession>),
    Text(Arc<dyn TextGenerationSession>),
    Embedding(Arc<dyn EmbeddingSession>),
}

impl SessionHandle {
    const fn kind(&self) -> SessionKind {
        match self {
            Self::Tensor(_) => SessionKind::Tensor,
            Self::Text(_) => SessionKind::TextGeneration,
            Self::Embedding(_) => SessionKind::Embedding,
        }
    }

    fn is_healthy(&self) -> bool {
        match self {
            Self::Tensor(_) => true,
            Self::Text(session) => session.is_healthy(),
            Self::Embedding(session) => session.is_healthy(),
        }
    }
}

// Held from before backend loading through the last running worker, even after close.
struct SessionSlot {
    kind: SessionKind,
    generation: u64,
}

struct ManagedSession {
    session_id: String,
    model_id: String,
    owner: String,
    handle: SessionHandle,
    slot: Arc<SessionSlot>,
    in_flight: usize,
    created_at_ms: u64,
    last_used_ms: u64,
    last_used: Instant,
}

type TerminateRun = Box<dyn FnOnce() + Send>;

#[derive(Clone, Default)]
pub struct RequestCancellation {
    cancelled: Arc<AtomicBool>,
    notify: Arc<Notify>,
    terminate: Arc<Mutex<Option<TerminateRun>>>,
}

impl RequestCancellation {
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.notify.notify_waiters();
        let terminate = self.terminate.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
        if let Some(terminate) = terminate {
            terminate();
        }
    }

    pub fn check(&self) -> Result<(), ModelError> {
        if self.is_cancelled() {
            return Err(ModelError::new(ModelErrorCode::Cancelled, "inference cancelled"));
        }
        Ok(())
    }

    // A request runs at most one ORT graph. Registration races with cancellation.
    pub fn set_terminator(&self, terminate: impl FnOnce() + Send + 'static) -> Result<(), ModelError> {
        let mut guard = self.terminate.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        self.check()?;
        *guard = Some(Box::new(terminate));
        drop(guard);
        Ok(())
    }

    pub async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

struct TrackedRequest {
    session_id: String,
    owner: String,
    token: RequestCancellation,
}

struct SessionManagerInner {
    generation: u64,
    slots: Vec<Weak<SessionSlot>>,
    sessions: HashMap<String, ManagedSession>,
    requests: HashMap<String, TrackedRequest>,
}

impl SessionManagerInner {
    fn unique_request_id(&self, requested: Option<String>) -> Result<String, ModelError> {
        let id = requested
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if self.requests.contains_key(&id) {
            return Err(ModelError::new(ModelErrorCode::InvalidInput, "request ID already active"));
        }
        Ok(id)
    }
}

pub struct ModelSessionManager {
    budget: SessionBudget,
    backends: Vec<Arc<dyn ModelBackend>>,
    inner: Arc<Mutex<SessionManagerInner>>,
}

/// RAII guard that decrements a session's `in_flight` count and cleans up tracked request state.
pub struct InFlightGuard {
    _slot: Arc<SessionSlot>,
    inner: Arc<Mutex<SessionManagerInner>>,
    session_id: String,
    request_id: String,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.requests.remove(&self.request_id);
            if let Some(session) = guard.sessions.get_mut(&self.session_id) {
                session.in_flight = session.in_flight.saturating_sub(1);
                session.last_used = Instant::now();
                session.last_used_ms = now_ms();
            }
        }
    }
}

fn normalize_owner(owner: &str) -> Result<String, ModelError> {
    let trimmed = owner.trim();
    if trimmed.is_empty() {
        return Err(ModelError::new(
            ModelErrorCode::InvalidInput,
            "session owner must not be empty",
        ));
    }
    Ok(trimmed.to_owned())
}

fn push_unique<T: PartialEq>(target: &mut Vec<T>, item: T) {
    if !target.contains(&item) {
        target.push(item);
    }
}

impl ModelSessionManager {
    #[must_use]
    pub fn new(backends: Vec<Arc<dyn ModelBackend>>, budget: SessionBudget) -> Self {
        Self {
            budget,
            backends,
            inner: Arc::new(Mutex::new(SessionManagerInner {
                generation: 0,
                slots: Vec::new(),
                sessions: HashMap::new(),
                requests: HashMap::new(),
            })),
        }
    }

    fn lock_inner(&self) -> Result<MutexGuard<'_, SessionManagerInner>, ModelError> {
        self.inner.lock().map_err(|_| {
            ModelError::new(
                ModelErrorCode::InferenceFailed,
                "model session manager state unavailable",
            )
        })
    }

    const fn max_sessions_for(&self, kind: SessionKind) -> usize {
        match kind {
            SessionKind::Tensor => self.budget.max_tensor_sessions,
            SessionKind::TextGeneration => self.budget.max_text_sessions,
            SessionKind::Embedding => self.budget.max_embedding_sessions,
        }
    }

    #[must_use]
    pub fn runtime_info(&self) -> RuntimeInfo {
        let mut supported_formats = Vec::new();
        let mut supported_capabilities = Vec::new();
        let mut providers = Vec::new();

        for backend in &self.backends {
            for &format in backend.supported_formats() {
                push_unique(&mut supported_formats, format);
            }
            for &capability in backend.supported_capabilities() {
                push_unique(&mut supported_capabilities, capability);
            }
            for provider in backend.supported_providers() {
                push_unique(&mut providers, provider);
            }
        }

        let default_provider = providers
            .first()
            .copied()
            .unwrap_or(ExecutionProvider::Cpu);

        RuntimeInfo {
            available: !self.backends.is_empty(),
            supported_formats,
            supported_capabilities,
            providers,
            default_provider,
        }
    }

    /// Selects a registered backend supporting both `format` and `capability`.
    ///
    /// # Errors
    /// Returns `CapabilityMismatch` or `UnsupportedPlatform` if no backend matches.
    pub fn select_backend(
        &self,
        format: ModelFormat,
        capability: ModelCapability,
    ) -> Result<Arc<dyn ModelBackend>, ModelError> {
        if self.backends.is_empty() {
            return Err(ModelError::new(
                ModelErrorCode::UnsupportedPlatform,
                "no local inference backends are registered",
            ));
        }

        self.backends
            .iter()
            .find(|backend| {
                backend.supported_formats().contains(&format)
                    && backend.supported_capabilities().contains(&capability)
            })
            .cloned()
            .ok_or_else(|| {
                ModelError::new(
                    ModelErrorCode::CapabilityMismatch,
                    format!(
                        "no backend supports format {format:?} with capability {capability:?}"
                    ),
                )
            })
    }

    /// Current page-load generation token.
    ///
    /// # Errors
    /// Returns `ModelError` if the lock is poisoned.
    pub fn generation(&self) -> Result<u64, ModelError> {
        Ok(self.lock_inner()?.generation)
    }

    fn evict_idle_locked(&self, inner: &mut SessionManagerInner, now: Instant) -> usize {
        let max_idle = if self.budget.idle_unload_ms == 0 {
            None
        } else {
            Some(Duration::from_millis(self.budget.idle_unload_ms))
        };
        let expired: Vec<String> = inner
            .sessions
            .iter()
            .filter(|(_, session)| {
                if session.in_flight != 0 {
                    return false;
                }
                if !session.handle.is_healthy() {
                    return true;
                }
                max_idle.is_some_and(|limit| now.saturating_duration_since(session.last_used) >= limit)
            })
            .map(|(id, _)| id.clone())
            .collect();
        let removed = expired.len();
        for id in expired {
            inner.sessions.remove(&id);
        }
        removed
    }

    fn reserve_slot(&self, kind: SessionKind) -> Result<Arc<SessionSlot>, ModelError> {
        let mut inner = self.lock_inner()?;
        self.evict_idle_locked(&mut inner, Instant::now());

        let limit = self.max_sessions_for(kind);
        if limit == 0 {
            return Err(ModelError::new(
                ModelErrorCode::ResourceLimit,
                format!("session budget for {kind:?} is zero"),
            ));
        }

        loop {
            inner.slots.retain(|slot| slot.strong_count() > 0);
            let count = inner.slots.iter().filter_map(Weak::upgrade)
                .filter(|slot| slot.kind == kind).count();
            if count < limit {
                let slot = Arc::new(SessionSlot { kind, generation: inner.generation });
                inner.slots.push(Arc::downgrade(&slot));
                return Ok(slot);
            }

            let lru_idle_id = inner
                .sessions
                .iter()
                .filter(|(_, session)| session.handle.kind() == kind && session.in_flight == 0)
                .min_by_key(|(_, session)| session.last_used)
                .map(|(id, _)| id.clone());

            let Some(evict_id) = lru_idle_id else {
                return Err(ModelError::new(
                    ModelErrorCode::ResourceLimit,
                    format!(
                        "maximum concurrent {kind:?} sessions ({limit}) reached and all are busy"
                    ),
                ));
            };
            inner.sessions.remove(&evict_id);
        }
    }

    fn register_session(
        &self,
        owner: String,
        model_id: String,
        slot: Arc<SessionSlot>,
        handle: SessionHandle,
    ) -> Result<String, ModelError> {
        let mut inner = self.lock_inner()?;
        if inner.generation != slot.generation {
            return Err(ModelError::new(
                ModelErrorCode::Cancelled,
                "page reloaded while opening model session",
            ));
        }
        debug_assert_eq!(slot.kind, handle.kind());

        let session_id = uuid::Uuid::new_v4().to_string();
        let timestamp = now_ms();
        inner.sessions.insert(
            session_id.clone(),
            ManagedSession {
                session_id: session_id.clone(),
                model_id,
                owner,
                handle,
                slot,
                in_flight: 0,
                created_at_ms: timestamp,
                last_used_ms: timestamp,
                last_used: Instant::now(),
            },
        );
        drop(inner);
        Ok(session_id)
    }

    /// Opens a Tensor inference session synchronously (call from `spawn_blocking`).
    ///
    /// # Errors
    /// Returns `ModelError` on backend mismatch, resource exhaustion, or load failure.
    pub fn open_tensor_session_blocking(
        &self,
        owner: &str,
        model_id: &str,
        format: ModelFormat,
        files: &ResolvedModelFiles,
        options: &TensorSessionOptions,
    ) -> Result<OpenedTensorSession, ModelError> {
        let owner = normalize_owner(owner)?;
        let backend = self.select_backend(format, ModelCapability::Tensor)?;

        let slot = self.reserve_slot(SessionKind::Tensor)?;

        let session: Arc<dyn TensorSession> = Arc::from(backend.open_tensor_session(files, options)?);
        let inputs = session.inputs().to_vec();
        let outputs = session.outputs().to_vec();
        let has_tokenizer = session.tokenizer().is_some();

        let session_id = self.register_session(
            owner,
            model_id.to_owned(),
            slot,
            SessionHandle::Tensor(session),
        )?;

        Ok(OpenedTensorSession {
            session_id,
            model_id: model_id.to_owned(),
            inputs,
            outputs,
            has_tokenizer,
        })
    }

    /// Opens a Text Generation session synchronously (call from `spawn_blocking`).
    ///
    /// # Errors
    /// Returns `ModelError` if no text backend is registered or loading fails.
    pub fn open_text_session_blocking(
        &self,
        owner: &str,
        model_id: &str,
        format: ModelFormat,
        files: &ResolvedModelFiles,
        options: &TextSessionOptions,
    ) -> Result<OpenedTextSession, ModelError> {
        let owner = normalize_owner(owner)?;
        let backend = self.select_backend(format, ModelCapability::TextGeneration)?;

        let slot = self.reserve_slot(SessionKind::TextGeneration)?;

        let session: Arc<dyn TextGenerationSession> =
            Arc::from(backend.open_text_session(files, options)?);
        let context_length = session.context_length();

        let session_id = self.register_session(
            owner,
            model_id.to_owned(),
            slot,
            SessionHandle::Text(session),
        )?;
        Ok(OpenedTextSession {
            session_id,
            model_id: model_id.to_owned(),
            context_length,
        })
    }

    /// Opens an Embedding session synchronously (call from `spawn_blocking`).
    ///
    /// # Errors
    /// Returns `ModelError` if no embedding backend is registered or loading fails.
    pub fn open_embedding_session_blocking(
        &self,
        owner: &str,
        model_id: &str,
        format: ModelFormat,
        files: &ResolvedModelFiles,
        options: &EmbeddingSessionOptions,
    ) -> Result<OpenedEmbeddingSession, ModelError> {
        let owner = normalize_owner(owner)?;
        let backend = self.select_backend(format, ModelCapability::Embedding)?;

        let slot = self.reserve_slot(SessionKind::Embedding)?;

        let session: Arc<dyn EmbeddingSession> =
            Arc::from(backend.open_embedding_session(files, options)?);
        let dimensions = session.dimensions();

        let session_id = self.register_session(
            owner,
            model_id.to_owned(),
            slot,
            SessionHandle::Embedding(session),
        )?;
        Ok(OpenedEmbeddingSession {
            session_id,
            model_id: model_id.to_owned(),
            dimensions,
        })
    }

    /// Acquires a tensor session for an inference or tokenizer call, registering cancellation state.
    ///
    /// # Errors
    /// Returns `SessionNotFound`, `PermissionDenied`, or `CapabilityMismatch`.
    pub fn acquire_tensor_session(
        &self,
        session_id: &str,
        expected_owner: Option<&str>,
        request_id: Option<String>,
    ) -> Result<(Arc<dyn TensorSession>, RequestCancellation, InFlightGuard), ModelError> {
        let mut inner = self.lock_inner()?;
        let req_id = inner.unique_request_id(request_id)?;
        let session = inner.sessions.get_mut(session_id).ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::SessionNotFound,
                format!("session not found: {session_id}"),
            )
        })?;

        if let Some(owner) = expected_owner
            && session.owner != owner.trim()
        {
            return Err(ModelError::new(
                ModelErrorCode::PermissionDenied,
                "session does not belong to caller",
            ));
        }

        let SessionHandle::Tensor(handle) = &session.handle else {
            return Err(ModelError::new(
                ModelErrorCode::CapabilityMismatch,
                "target session is not a tensor session",
            ));
        };
        let handle = Arc::clone(handle);
        let slot = Arc::clone(&session.slot);
        let owner = session.owner.clone();
        session.in_flight += 1;
        session.last_used = Instant::now();
        session.last_used_ms = now_ms();

        let token = RequestCancellation::default();
        inner.requests.insert(
            req_id.clone(),
            TrackedRequest {
                session_id: session_id.to_owned(),
                owner,
                token: token.clone(),
            },
        );
        drop(inner);

        let guard = InFlightGuard {
            _slot: slot,
            inner: Arc::clone(&self.inner),
            session_id: session_id.to_owned(),
            request_id: req_id,
        };
        Ok((handle, token, guard))
    }

    /// Acquires a text generation session, registering cancellation state.
    ///
    /// # Errors
    /// Returns `SessionNotFound`, `PermissionDenied`, or `CapabilityMismatch`.
    pub fn acquire_text_session(
        &self,
        session_id: &str,
        expected_owner: Option<&str>,
        request_id: Option<String>,
    ) -> Result<(Arc<dyn TextGenerationSession>, RequestCancellation, InFlightGuard), ModelError> {
        let mut inner = self.lock_inner()?;
        let req_id = inner.unique_request_id(request_id)?;
        let session = inner.sessions.get_mut(session_id).ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::SessionNotFound,
                format!("session not found: {session_id}"),
            )
        })?;

        if let Some(owner) = expected_owner
            && session.owner != owner.trim()
        {
            return Err(ModelError::new(
                ModelErrorCode::PermissionDenied,
                "session does not belong to caller",
            ));
        }

        let SessionHandle::Text(handle) = &session.handle else {
            return Err(ModelError::new(
                ModelErrorCode::CapabilityMismatch,
                "target session is not a text generation session",
            ));
        };
        let handle = Arc::clone(handle);
        let slot = Arc::clone(&session.slot);
        let owner = session.owner.clone();
        session.in_flight += 1;
        session.last_used = Instant::now();
        session.last_used_ms = now_ms();

        let token = RequestCancellation::default();
        inner.requests.insert(
            req_id.clone(),
            TrackedRequest {
                session_id: session_id.to_owned(),
                owner,
                token: token.clone(),
            },
        );
        drop(inner);

        let guard = InFlightGuard {
            _slot: slot,
            inner: Arc::clone(&self.inner),
            session_id: session_id.to_owned(),
            request_id: req_id,
        };
        Ok((handle, token, guard))
    }

    /// Acquires an embedding session, registering cancellation state.
    ///
    /// # Errors
    /// Returns `SessionNotFound`, `PermissionDenied`, or `CapabilityMismatch`.
    pub fn acquire_embedding_session(
        &self,
        session_id: &str,
        expected_owner: Option<&str>,
        request_id: Option<String>,
    ) -> Result<(Arc<dyn EmbeddingSession>, RequestCancellation, InFlightGuard), ModelError> {
        let mut inner = self.lock_inner()?;
        let req_id = inner.unique_request_id(request_id)?;
        let session = inner.sessions.get_mut(session_id).ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::SessionNotFound,
                format!("session not found: {session_id}"),
            )
        })?;

        if let Some(owner) = expected_owner
            && session.owner != owner.trim()
        {
            return Err(ModelError::new(
                ModelErrorCode::PermissionDenied,
                "session does not belong to caller",
            ));
        }

        let SessionHandle::Embedding(handle) = &session.handle else {
            return Err(ModelError::new(
                ModelErrorCode::CapabilityMismatch,
                "target session is not an embedding session",
            ));
        };
        let handle = Arc::clone(handle);
        let slot = Arc::clone(&session.slot);
        let owner = session.owner.clone();
        session.in_flight += 1;
        session.last_used = Instant::now();
        session.last_used_ms = now_ms();

        let token = RequestCancellation::default();
        inner.requests.insert(
            req_id.clone(),
            TrackedRequest {
                session_id: session_id.to_owned(),
                owner,
                token: token.clone(),
            },
        );
        drop(inner);

        let guard = InFlightGuard {
            _slot: slot,
            inner: Arc::clone(&self.inner),
            session_id: session_id.to_owned(),
            request_id: req_id,
        };
        Ok((handle, token, guard))
    }

    /// Evicts a session if its underlying backend process is no longer healthy.
    ///
    /// # Errors
    /// Returns `ModelError` if manager state lock is poisoned.
    pub fn evict_if_unhealthy(&self, session_id: &str) -> Result<bool, ModelError> {
        let mut inner = self.lock_inner()?;
        let unhealthy = inner
            .sessions
            .get(session_id)
            .is_some_and(|session| !session.handle.is_healthy());
        if !unhealthy {
            return Ok(false);
        }
        for tracked in inner.requests.values() {
            if tracked.session_id == session_id {
                tracked.token.cancel();
            }
        }
        Ok(inner.sessions.remove(session_id).is_some())
    }

    /// Cancels an in-flight or queued request by its `request_id`.
    ///
    /// # Errors
    /// Returns `ModelError` if manager state lock is poisoned.
    pub fn cancel_request(&self, request_id: &str) -> Result<bool, ModelError> {
        let token = self
            .lock_inner()?
            .requests
            .get(request_id)
            .map(|tracked| tracked.token.clone());
        if let Some(token) = token {
            token.cancel();
            return Ok(true);
        }
        Ok(false)
    }

    /// Closes a single session and cancels any active requests targeting it.
    ///
    /// # Errors
    /// Returns `ModelError` if manager state lock is poisoned.
    pub fn close_session(&self, session_id: &str) -> Result<bool, ModelError> {
        let mut inner = self.lock_inner()?;
        for tracked in inner.requests.values() {
            if tracked.session_id == session_id {
                tracked.token.cancel();
            }
        }
        Ok(inner.sessions.remove(session_id).is_some())
    }

    /// Releases all sessions owned by `owner` and cancels their active requests.
    ///
    /// # Errors
    /// Returns `ModelError` if manager state lock is poisoned.
    pub fn release_owner_sessions(&self, owner: &str) -> Result<usize, ModelError> {
        let owner = owner.trim();
        let mut inner = self.lock_inner()?;
        for tracked in inner.requests.values() {
            if tracked.owner == owner {
                tracked.token.cancel();
            }
        }
        let before = inner.sessions.len();
        inner.sessions.retain(|_, session| session.owner != owner);
        Ok(before - inner.sessions.len())
    }

    /// Releases all sessions associated with a `model_id` (e.g. when removing a model).
    ///
    /// # Errors
    /// Returns `ModelError` if manager state lock is poisoned.
    pub fn release_model_sessions(&self, model_id: &str) -> Result<usize, ModelError> {
        let mut inner = self.lock_inner()?;
        let victim_ids: Vec<String> = inner
            .sessions
            .iter()
            .filter(|(_, session)| session.model_id == model_id)
            .map(|(id, _)| id.clone())
            .collect();
        for tracked in inner.requests.values() {
            if victim_ids.iter().any(|id| id == &tracked.session_id) {
                tracked.token.cancel();
            }
        }
        for id in &victim_ids {
            inner.sessions.remove(id);
        }
        drop(inner);
        Ok(victim_ids.len())
    }

    /// Releases all sessions and cancels all active requests (used on page reload).
    pub fn reset_all_sessions(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.generation = inner.generation.wrapping_add(1);
            for tracked in inner.requests.values() {
                tracked.token.cancel();
            }
            inner.sessions.clear();
        }
    }

    /// Evicts any idle sessions that exceeded `idle_unload_ms`.
    ///
    /// # Errors
    /// Returns `ModelError` if manager state lock is poisoned.
    pub fn evict_idle_sessions(&self) -> Result<usize, ModelError> {
        let mut inner = self.lock_inner()?;
        Ok(self.evict_idle_locked(&mut inner, Instant::now()))
    }

    /// Lists currently resident sessions (never exposing filesystem paths).
    ///
    /// # Errors
    /// Returns `ModelError` if manager state lock is poisoned.
    pub fn list_sessions(&self) -> Result<Vec<ActiveSessionSummary>, ModelError> {
        let mut list: Vec<ActiveSessionSummary> = self
            .lock_inner()?
            .sessions
            .values()
            .map(|session| ActiveSessionSummary {
                session_id: session.session_id.clone(),
                model_id: session.model_id.clone(),
                owner: session.owner.clone(),
                kind: session.handle.kind(),
                in_flight: session.in_flight,
                created_at_ms: session.created_at_ms,
                last_used_ms: session.last_used_ms,
            })
            .collect();
        list.sort_by_key(|item| item.created_at_ms);
        Ok(list)
    }
}
