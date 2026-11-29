use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

use serde::Deserialize;
use tauri::{
    AppHandle, Manager, State, Webview, WebviewWindow,
    async_runtime::spawn_blocking,
    ipc::{InvokeBody, Request, Response},
    webview::{PageLoadEvent, PageLoadPayload},
};
use tauri_plugin_dialog::DialogExt;

#[cfg(test)]
#[path = "../tests/unit/session_files.rs"]
mod tests;

const MAX_FILE_CHUNK_BYTES: usize = 4 * 1024 * 1024;
const FILE_CLOSED: &str = "File access has expired";
const FILE_GRANT_HEADER: &str = "x-amll-file-grant";

#[derive(Default)]
pub struct FileSession {
    generation: u64,
    startup_consumed: bool,
    files: HashMap<String, GrantedFile>,
}

struct GrantedFile {
    path: PathBuf,
    create: bool,
    writable: bool,
}

impl GrantedFile {
    fn replace(&mut self, temp: tempfile::NamedTempFile) -> Result<(), String> {
        if self.create {
            temp.as_file().sync_all().map_err(io_error)?;
            temp.persist_noclobber(&self.path)
                .map_err(|error| io_error(error.error))?;
            self.create = false;
        } else {
            let permissions = regular_file(&self.path).map_err(io_error)?.permissions();
            if permissions.readonly() {
                return Err("File is read-only".into());
            }
            temp.as_file()
                .set_permissions(permissions)
                .map_err(io_error)?;
            temp.as_file().sync_all().map_err(io_error)?;
            temp.persist(&self.path)
                .map_err(|error| io_error(error.error))?;
        }
        Ok(())
    }
}

pub type FileSessionState = Mutex<FileSession>;

#[derive(serde::Serialize)]
pub struct OpenedFile {
    id: String,
    name: String,
    writable: bool,
}

fn lock_session(state: &FileSessionState) -> Result<MutexGuard<'_, FileSession>, String> {
    state.lock().map_err(|_| "File session unavailable".into())
}

impl FileSession {
    fn add(&mut self, file: GrantedFile, name: String) -> OpenedFile {
        let id = uuid::Uuid::new_v4().to_string();
        let writable = file.writable;
        self.files.insert(id.clone(), file);
        OpenedFile { id, name, writable }
    }

    fn file(&self, id: &str) -> Result<&GrantedFile, String> {
        self.files.get(id).ok_or_else(|| FILE_CLOSED.into())
    }
}

pub fn on_page_load(webview: &Webview, payload: &PageLoadPayload<'_>) {
    if webview.label() == "main"
        && payload.event() == PageLoadEvent::Started
        && let Ok(mut session) = lock_session(&webview.state::<FileSessionState>())
    {
        session.generation += 1;
        session.files.clear();
    }
}

fn io_error(error: io::Error) -> String {
    format!("File I/O failed ({})", error.kind())
}

fn file_name(path: &Path) -> Result<String, String> {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .ok_or_else(|| "Invalid file name".into())
}

fn regular_file(path: &Path) -> io::Result<fs::Metadata> {
    let metadata = path.symlink_metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Expected a regular file",
        ));
    }
    Ok(metadata)
}

fn valid_picker_extension(extension: &str) -> bool {
    let alphanumeric = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    extension.len() <= 15
        && extension
            .as_bytes()
            .first()
            .is_some_and(|byte| alphanumeric(*byte))
        && extension
            .bytes()
            .all(|byte| alphanumeric(byte) || byte == b'+')
}

#[tauri::command]
pub fn take_startup_file(state: State<'_, FileSessionState>) -> Result<Option<OpenedFile>, String> {
    let mut session = lock_session(&state)?;
    if std::mem::replace(&mut session.startup_consumed, true) {
        return Ok(None);
    }
    let Some(argument) = std::env::args_os().nth(1) else {
        return Ok(None);
    };
    let original = Path::new(&argument);
    let Ok(path) = original.canonicalize() else {
        return Ok(None);
    };
    if regular_file(&path).is_err() {
        return Ok(None);
    }
    Ok(Some(session.add(
        GrantedFile {
            path,
            create: false,
            writable: true,
        },
        file_name(original)?,
    )))
}

#[tauri::command]
pub async fn pick_session_file(
    window: WebviewWindow,
    state: State<'_, FileSessionState>,
    suggested_name: Option<String>,
    writable: Option<bool>,
    extensions: Option<Vec<String>>,
) -> Result<Option<OpenedFile>, String> {
    let extensions = extensions.unwrap_or_default();
    if !extensions
        .iter()
        .all(|extension| valid_picker_extension(extension))
    {
        return Err("Invalid file picker extension".into());
    }
    let generation = lock_session(&state)?.generation;
    let save = suggested_name.is_some();
    let dialog = window.dialog().file();
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&window);
    let dialog = if extensions.is_empty() {
        dialog
    } else {
        let extensions: Vec<_> = extensions.iter().map(String::as_str).collect();
        dialog.add_filter(extensions.join(", "), &extensions)
    };

    let selected = spawn_blocking(move || {
        if let Some(suggested_name) = suggested_name {
            let suggested_name = file_name(Path::new(&suggested_name))?;
            Ok::<_, String>(dialog.set_file_name(suggested_name).blocking_save_file())
        } else {
            Ok(dialog.blocking_pick_file())
        }
    })
    .await
    .map_err(|error| error.to_string())??;
    let Some(selected) = selected else {
        return Ok(None);
    };
    let selected = selected.into_path().map_err(|error| error.to_string())?;
    let name = file_name(&selected)?;
    let file = spawn_blocking(move || {
        let path = if save {
            let directory = selected
                .parent()
                .ok_or_else(|| "Invalid save location".to_string())?
                .canonicalize()
                .map_err(io_error)?;
            directory.join(
                selected
                    .file_name()
                    .ok_or_else(|| "Invalid file name".to_string())?,
            )
        } else {
            selected.canonicalize().map_err(io_error)?
        };
        let create = match regular_file(&path) {
            Ok(_) => false,
            Err(error) if save && error.kind() == io::ErrorKind::NotFound => true,
            Err(error) => return Err(io_error(error)),
        };
        Ok(GrantedFile {
            path,
            create,
            writable: save || writable.unwrap_or(true),
        })
    })
    .await
    .map_err(|error| error.to_string())??;
    let mut session = lock_session(&state)?;
    if session.generation != generation {
        return Ok(None);
    }
    Ok(Some(session.add(file, name)))
}

#[tauri::command]
pub async fn read_session_file_text(
    state: State<'_, FileSessionState>,
    id: String,
) -> Result<String, String> {
    let path = lock_session(&state)?.file(&id)?.path.clone();
    spawn_blocking(move || {
        regular_file(&path).map_err(io_error)?;
        let mut text = String::from_utf8(fs::read(path).map_err(io_error)?)
            .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned());
        if text.starts_with('\u{feff}') {
            text.drain(..3);
        }
        Ok(text)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn read_session_file_chunk(
    state: State<'_, FileSessionState>,
    id: String,
    offset: u64,
    length: usize,
) -> Result<Response, String> {
    if length > MAX_FILE_CHUNK_BYTES {
        return Err("File chunk exceeds 4 MiB".into());
    }
    let path = lock_session(&state)?.file(&id)?.path.clone();
    spawn_blocking(move || {
        regular_file(&path).map_err(io_error)?;
        let mut file = File::open(path).map_err(io_error)?;
        if offset >= file.metadata().map_err(io_error)?.len() {
            return Ok(Response::new(Vec::new()));
        }
        file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
        let mut bytes = Vec::with_capacity(length);
        file.take(length as u64)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        Ok(Response::new(bytes))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn write_session_file(
    app: AppHandle,
    state: State<'_, FileSessionState>,
    request: Request<'_>,
) -> Result<(), String> {
    let id = request
        .headers()
        .get(FILE_GRANT_HEADER)
        .and_then(|header| header.to_str().ok())
        .ok_or(FILE_CLOSED)?
        .to_owned();
    let path = {
        let session = lock_session(&state)?;
        let file = session.file(&id)?;
        if !file.writable {
            return Err("File access is read-only".into());
        }
        file.path.clone()
    };
    let content = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(value) => {
            Vec::<u8>::deserialize(value).map_err(|_| "Invalid file content".to_string())?
        }
    };
    spawn_blocking(move || {
        let directory = path
            .parent()
            .ok_or_else(|| "Invalid file location".to_string())?;
        let mut temp = tempfile::NamedTempFile::new_in(directory).map_err(io_error)?;
        temp.write_all(&content).map_err(io_error)?;

        // Hold the session lock through replacement so close or reload can revoke a pending save.
        let state = app.state::<FileSessionState>();
        let mut session = lock_session(&state)?;
        let file = session.files.get_mut(&id).ok_or(FILE_CLOSED)?;
        file.replace(temp)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn close_session_file(state: State<'_, FileSessionState>, id: String) -> Result<(), String> {
    lock_session(&state)?.files.remove(&id);
    Ok(())
}
