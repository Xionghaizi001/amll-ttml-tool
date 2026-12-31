use std::{
    collections::{HashMap, HashSet},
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
    runtime::{Runtime, RuntimeStore},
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
    _lease: Option<std::fs::File>,
    kind: SessionKind,
}

/// Captured before queuing any filesystem or backend work.
pub struct OpenTicket {
    owner: String,
    model_id: String,
    invalidated: AtomicBool,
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
        let terminate = self
            .terminate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(terminate) = terminate {
            terminate();
        }
    }

    pub fn check(&self) -> Result<(), ModelError> {
        if self.is_cancelled() {
            return Err(ModelError::new(
                ModelErrorCode::Cancelled,
                "inference cancelled",
            ));
        }
        Ok(())
    }

    // Batched requests run one ORT graph at a time. Registration races with cancellation.
    pub fn set_terminator(
        &self,
        terminate: impl FnOnce() + Send + 'static,
    ) -> Result<(), ModelError> {
        let mut guard = self
            .terminate
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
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
    token: RequestCancellation,
}

// Request IDs are local to one owner and may be reused by another.
type RequestKey = (String, String);

struct SessionManagerInner {
    owners: HashSet<String>,
    opening: Vec<Weak<OpenTicket>>,
    slots: Vec<Weak<SessionSlot>>,
    sessions: HashMap<String, ManagedSession>,
    requests: HashMap<RequestKey, TrackedRequest>,
}

impl SessionManagerInner {
    fn check_owner(&self, owner: &str) -> Result<(), ModelError> {
        if !self.owners.contains(owner) {
            return Err(ModelError::new(
                ModelErrorCode::PermissionDenied,
                "invalid session owner",
            ));
        }
        Ok(())
    }

    fn check_ticket(&self, ticket: &OpenTicket) -> Result<(), ModelError> {
        if ticket.invalidated.load(Ordering::Relaxed) || !self.owners.contains(&ticket.owner) {
            return Err(ModelError::new(
                ModelErrorCode::Cancelled,
                "model or owner changed during load",
            ));
        }
        Ok(())
    }
}

pub struct ModelSessionManager {
    store: Option<RuntimeStore>,
    budget: SessionBudget,
    backends: Vec<Arc<dyn ModelBackend>>,
    inner: Arc<Mutex<SessionManagerInner>>,
}

/// RAII guard that decrements a session's `in_flight` count and cleans up tracked request state.
pub struct InFlightGuard {
    _slot: Arc<SessionSlot>,
    inner: Arc<Mutex<SessionManagerInner>>,
    session_id: String,
    request_id: RequestKey,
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
            store: None,
            backends,
            inner: Arc::new(Mutex::new(SessionManagerInner {
                owners: HashSet::new(),
                opening: Vec::new(),
                slots: Vec::new(),
                sessions: HashMap::new(),
                requests: HashMap::new(),
            })),
        }
    }

    pub(crate) fn desktop(store: RuntimeStore) -> Self {
        Self {
            store: Some(store),
            ..Self::new(Vec::new(), SessionBudget::default())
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

        if let Some(store) = &self.store {
            for format in [ModelFormat::Onnx, ModelFormat::Gguf] {
                if let Ok(loaded) = store.resolve(Runtime::for_format(format)) {
                    supported_formats.push(format);
                    for &capability in loaded.backend.supported_capabilities() {
                        push_unique(&mut supported_capabilities, capability);
                    }
                    for provider in loaded.providers {
                        push_unique(&mut providers, provider);
                    }
                }
            }
        }
        for backend in self
            .backends
            .iter()
            .filter(|backend| backend.is_available())
        {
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
            .iter()
            .copied()
            .find(|&provider| provider != ExecutionProvider::Cpu)
            .unwrap_or(ExecutionProvider::Cpu);

        RuntimeInfo {
            available: !supported_formats.is_empty(),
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
    pub(crate) fn select_backend(
        &self,
        format: ModelFormat,
        capability: ModelCapability,
    ) -> Result<(Arc<dyn ModelBackend>, Option<std::fs::File>), ModelError> {
        if let Some(store) = &self.store {
            let loaded = store.resolve(Runtime::for_format(format))?;
            if !loaded
                .backend
                .supported_capabilities()
                .contains(&capability)
            {
                return Err(ModelError::new(
                    ModelErrorCode::CapabilityMismatch,
                    "unsupported runtime capability",
                ));
            }
            return Ok((loaded.backend, Some(loaded.lease)));
        }
        let mut unavailable = self.backends.is_empty();
        for backend in &self.backends {
            if backend.supported_formats().contains(&format)
                && backend.supported_capabilities().contains(&capability)
            {
                if backend.is_available() {
                    return Ok((Arc::clone(backend), None));
                }
                unavailable = true;
            }
        }
        if unavailable {
            return Err(ModelError::new(
                ModelErrorCode::UnsupportedPlatform,
                format!("runtime for {format:?} is unavailable"),
            ));
        }
        Err(ModelError::new(
            ModelErrorCode::CapabilityMismatch,
            format!("no backend supports format {format:?} with capability {capability:?}"),
        ))
    }

    pub(super) fn collect_unused_runtimes(&self) {
        if let Some(store) = &self.store {
            store.collect_unused();
        }
    }

    pub const fn idle_unload_ms(&self) -> u64 {
        self.budget.idle_unload_ms
    }

    /// Issue a fresh capability per host/plugin lifetime. Never return it in session summaries.
    pub fn create_owner(&self) -> Result<String, ModelError> {
        let owner = uuid::Uuid::new_v4().to_string();
        self.lock_inner()?.owners.insert(owner.clone());
        Ok(owner)
    }

    pub fn begin_open(&self, owner: &str, model_id: &str) -> Result<Arc<OpenTicket>, ModelError> {
        let mut inner = self.lock_inner()?;
        inner.check_owner(owner)?;
        let ticket = Arc::new(OpenTicket {
            owner: owner.to_owned(),
            model_id: model_id.to_owned(),
            invalidated: AtomicBool::new(false),
        });
        inner.opening.retain(|pending| pending.strong_count() > 0);
        inner.opening.push(Arc::downgrade(&ticket));
        drop(inner);
        Ok(ticket)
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
                max_idle
                    .is_some_and(|limit| now.saturating_duration_since(session.last_used) >= limit)
            })
            .map(|(id, _)| id.clone())
            .collect();
        let removed = expired.len();
        for id in expired {
            inner.sessions.remove(&id);
        }
        removed
    }

    fn reserve_slot(
        &self,
        ticket: &OpenTicket,
        kind: SessionKind,
        lease: Option<std::fs::File>,
    ) -> Result<Arc<SessionSlot>, ModelError> {
        let mut inner = self.lock_inner()?;
        inner.check_ticket(ticket)?;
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
            let count = inner
                .slots
                .iter()
                .filter_map(Weak::upgrade)
                .filter(|slot| slot.kind == kind)
                .count();
            if count < limit {
                let slot = Arc::new(SessionSlot {
                    kind,
                    _lease: lease,
                });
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
        ticket: &OpenTicket,
        slot: Arc<SessionSlot>,
        handle: SessionHandle,
    ) -> Result<String, ModelError> {
        let mut inner = self.lock_inner()?;
        inner.check_ticket(ticket)?;
        debug_assert_eq!(slot.kind, handle.kind());

        let session_id = uuid::Uuid::new_v4().to_string();
        let timestamp = now_ms();
        inner.sessions.insert(
            session_id.clone(),
            ManagedSession {
                session_id: session_id.clone(),
                model_id: ticket.model_id.clone(),
                owner: ticket.owner.clone(),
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
        ticket: &OpenTicket,
        format: ModelFormat,
        files: &ResolvedModelFiles,
        options: &TensorSessionOptions,
    ) -> Result<OpenedTensorSession, ModelError> {
        let (backend, lease) = self.select_backend(format, ModelCapability::Tensor)?;

        let slot = self.reserve_slot(ticket, SessionKind::Tensor, lease)?;

        let session: Arc<dyn TensorSession> =
            Arc::from(backend.open_tensor_session(files, options)?);
        let inputs = session.inputs().to_vec();
        let outputs = session.outputs().to_vec();
        let has_tokenizer = session.tokenizer().is_some();

        let session_id = self.register_session(ticket, slot, SessionHandle::Tensor(session))?;

        Ok(OpenedTensorSession {
            session_id,
            model_id: ticket.model_id.clone(),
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
        ticket: &OpenTicket,
        format: ModelFormat,
        files: &ResolvedModelFiles,
        options: &TextSessionOptions,
    ) -> Result<OpenedTextSession, ModelError> {
        let (backend, lease) = self.select_backend(format, ModelCapability::TextGeneration)?;

        let slot = self.reserve_slot(ticket, SessionKind::TextGeneration, lease)?;

        let session: Arc<dyn TextGenerationSession> =
            Arc::from(backend.open_text_session(files, options)?);
        let context_length = session.context_length();

        let session_id = self.register_session(ticket, slot, SessionHandle::Text(session))?;
        Ok(OpenedTextSession {
            session_id,
            model_id: ticket.model_id.clone(),
            context_length,
        })
    }

    /// Opens an Embedding session synchronously (call from `spawn_blocking`).
    ///
    /// # Errors
    /// Returns `ModelError` if no embedding backend is registered or loading fails.
    pub fn open_embedding_session_blocking(
        &self,
        ticket: &OpenTicket,
        format: ModelFormat,
        files: &ResolvedModelFiles,
        options: &EmbeddingSessionOptions,
    ) -> Result<OpenedEmbeddingSession, ModelError> {
        let (backend, lease) = self.select_backend(format, ModelCapability::Embedding)?;

        let slot = self.reserve_slot(ticket, SessionKind::Embedding, lease)?;

        let session: Arc<dyn EmbeddingSession> =
            Arc::from(backend.open_embedding_session(files, options)?);
        let dimensions = session.dimensions();

        let session_id = self.register_session(ticket, slot, SessionHandle::Embedding(session))?;
        Ok(OpenedEmbeddingSession {
            session_id,
            model_id: ticket.model_id.clone(),
            dimensions,
        })
    }

    fn acquire<T>(
        &self,
        session_id: &str,
        owner: &str,
        request_id: Option<String>,
        select: impl FnOnce(&SessionHandle) -> Option<T>,
    ) -> Result<(T, RequestCancellation, InFlightGuard), ModelError> {
        let mut inner = self.lock_inner()?;
        inner.check_owner(owner)?;
        let id = request_id
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let key = (owner.to_owned(), id);
        if inner.requests.contains_key(&key) {
            return Err(ModelError::new(
                ModelErrorCode::InvalidInput,
                "request ID already active",
            ));
        }
        let session = inner
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| ModelError::new(ModelErrorCode::SessionNotFound, "session not found"))?;
        if session.owner != owner {
            return Err(ModelError::new(
                ModelErrorCode::PermissionDenied,
                "session does not belong to caller",
            ));
        }
        let handle = select(&session.handle).ok_or_else(|| {
            ModelError::new(
                ModelErrorCode::CapabilityMismatch,
                "incorrect model session kind",
            )
        })?;
        let slot = Arc::clone(&session.slot);
        session.in_flight += 1;
        session.last_used = Instant::now();
        session.last_used_ms = now_ms();

        let token = RequestCancellation::default();
        inner.requests.insert(
            key.clone(),
            TrackedRequest {
                session_id: session_id.to_owned(),
                token: token.clone(),
            },
        );
        drop(inner);
        let guard = InFlightGuard {
            _slot: slot,
            inner: Arc::clone(&self.inner),
            session_id: session_id.to_owned(),
            request_id: key,
        };
        Ok((handle, token, guard))
    }

    pub fn acquire_tensor_session(
        &self,
        session_id: &str,
        owner: &str,
        request_id: Option<String>,
    ) -> Result<(Arc<dyn TensorSession>, RequestCancellation, InFlightGuard), ModelError> {
        self.acquire(session_id, owner, request_id, |handle| match handle {
            SessionHandle::Tensor(session) => Some(Arc::clone(session)),
            _ => None,
        })
    }

    pub fn acquire_text_session(
        &self,
        session_id: &str,
        owner: &str,
        request_id: Option<String>,
    ) -> Result<
        (
            Arc<dyn TextGenerationSession>,
            RequestCancellation,
            InFlightGuard,
        ),
        ModelError,
    > {
        self.acquire(session_id, owner, request_id, |handle| match handle {
            SessionHandle::Text(session) => Some(Arc::clone(session)),
            _ => None,
        })
    }

    pub fn acquire_embedding_session(
        &self,
        session_id: &str,
        owner: &str,
        request_id: Option<String>,
    ) -> Result<
        (
            Arc<dyn EmbeddingSession>,
            RequestCancellation,
            InFlightGuard,
        ),
        ModelError,
    > {
        self.acquire(session_id, owner, request_id, |handle| match handle {
            SessionHandle::Embedding(session) => Some(Arc::clone(session)),
            _ => None,
        })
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
    pub fn cancel_request(&self, owner: &str, request_id: &str) -> Result<bool, ModelError> {
        let inner = self.lock_inner()?;
        inner.check_owner(owner)?;
        let token = inner
            .requests
            .get(&(owner.to_owned(), request_id.to_owned()))
            .map(|tracked| tracked.token.clone());
        drop(inner);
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
    pub fn close_session(&self, owner: &str, session_id: &str) -> Result<bool, ModelError> {
        let mut inner = self.lock_inner()?;
        inner.check_owner(owner)?;
        if inner
            .sessions
            .get(session_id)
            .is_some_and(|s| s.owner != owner)
        {
            return Err(ModelError::new(
                ModelErrorCode::PermissionDenied,
                "session does not belong to caller",
            ));
        }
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
        let mut inner = self.lock_inner()?;
        if !inner.owners.remove(owner) {
            return Ok(0);
        }
        for ((request_owner, _), tracked) in &inner.requests {
            if request_owner == owner {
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
        for ticket in inner.opening.iter().filter_map(Weak::upgrade) {
            if ticket.model_id == model_id {
                ticket.invalidated.store(true, Ordering::Relaxed);
            }
        }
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
            inner.owners.clear();
            inner.opening.clear();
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

    /// Counts resident sessions across owners for the host settings page.
    ///
    /// # Errors
    /// Returns `ModelError` if manager state lock is poisoned.
    pub fn resident_counts(&self) -> Result<HashMap<String, usize>, ModelError> {
        let inner = self.lock_inner()?;
        let mut counts = HashMap::new();
        for session in inner.sessions.values() {
            *counts.entry(session.model_id.clone()).or_default() += 1;
        }
        Ok(counts)
    }

    /// Lists currently resident sessions (never exposing filesystem paths).
    ///
    /// # Errors
    /// Returns `ModelError` if manager state lock is poisoned.
    pub fn list_sessions(&self, owner: &str) -> Result<Vec<ActiveSessionSummary>, ModelError> {
        let inner = self.lock_inner()?;
        inner.check_owner(owner)?;
        let mut list: Vec<ActiveSessionSummary> = inner
            .sessions
            .values()
            .filter(|session| session.owner == owner)
            .map(|session| ActiveSessionSummary {
                session_id: session.session_id.clone(),
                model_id: session.model_id.clone(),
                kind: session.handle.kind(),
                in_flight: session.in_flight,
                created_at_ms: session.created_at_ms,
                last_used_ms: session.last_used_ms,
            })
            .collect();
        drop(inner);
        list.sort_by_key(|item| item.created_at_ms);
        Ok(list)
    }
}
