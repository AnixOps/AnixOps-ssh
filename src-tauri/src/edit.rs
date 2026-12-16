//! Remote editing with recoverable local copies. Downloads and uploads go
//! through the transfer queue. Only the edited file survives an interrupted save.

use crate::settings;
use easyssh_core::edit::draft::{Disk, Draft, STAGING};
use easyssh_core::edit::{self, EditWatch};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

/// How long a file must stay unchanged before a save is reported.
const DEBOUNCE: Duration = Duration::from_millis(500);

#[derive(Default)]
pub struct Edits {
    active: Mutex<HashMap<String, Document>>,
}

struct Document {
    draft: Draft,
    watch: Option<EditWatch>,
}

impl Edits {
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, HashMap<String, Document>>, String> {
        self.active
            .lock()
            .map_err(|_| "edit state is unavailable".to_owned())
    }
}

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|dir| dir.join("editing"))
        .map_err(|error| error.to_string())
}

/// True when `path` is a file the edit feature owns, so a command from the
/// window cannot write or delete anywhere else.
pub fn owns(app: &AppHandle, path: &Path) -> bool {
    root(app).is_ok_and(|root| edit::is_inside(&root, path) && path != root)
}

/// A download never handed to an editor and an upload snapshot are the
/// only disposable items. All unacknowledged working copies survive restart.
pub fn clean_staging(app: &AppHandle) {
    if let Ok(root) = root(app) {
        let _ = std::fs::remove_dir_all(root.join(STAGING));
    }
}

#[tauri::command]
pub async fn edit_recoveries(
    app: AppHandle,
    edits: State<'_, Edits>,
    host_id: String,
) -> Result<Vec<PathBuf>, String> {
    let root = root(&app)?;
    let active = edits.lock()?;
    edit::draft::recoveries(&root, &host_id, active.values().map(|doc| &doc.draft))
        .map_err(|error| error.to_string())
}

#[derive(Serialize)]
pub struct Prepared {
    token: String,
    local: String,
    recovered: bool,
}

/// Reserve the remote document before downloading. Every open gets its own
/// token so a late callback from an old tab can never stop a newer watch.
#[tauri::command]
pub fn edit_prepare(
    app: AppHandle,
    edits: State<'_, Edits>,
    host_id: String,
    remote: String,
) -> Result<Prepared, String> {
    let root = root(&app)?;
    let mut active = edits.lock()?;
    let draft = Draft::prepare(
        &root,
        &host_id,
        &remote,
        active.values().map(|doc| &doc.draft),
    )
    .map_err(|error| error.to_string())?;
    let token = uuid::Uuid::new_v4().to_string();
    let local = draft
        .download
        .as_ref()
        .unwrap_or(&draft.local)
        .to_string_lossy()
        .into_owned();
    let recovered = draft.download.is_none();
    active.insert(token.clone(), Document { draft, watch: None });
    Ok(Prepared {
        token,
        local,
        recovered,
    })
}

/// Opens the copy with the editor from the settings, or the system's
/// default application for the file.
#[tauri::command]
pub fn edit_open(app: AppHandle, local: String) -> Result<(), String> {
    let path = PathBuf::from(&local);
    if !owns(&app, &path) {
        return Err("not a file of the editor cache".to_owned());
    }
    // A binary hangs a text editor; the window downloads it instead. The
    // window looks for these words (remoteEdit.ts BINARY_CONTENT).
    if edit::file_looks_binary(&path).map_err(|error| error.to_string())? {
        return Err("binary file".to_owned());
    }
    let command = settings::editor_command();
    let parts = edit::split_command(&command);
    if let Some((program, args)) = parts.split_first() {
        std::process::Command::new(program)
            .args(args)
            .arg(&path)
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("{program}: {error}"))
    } else {
        app.opener()
            .open_path(local, None::<&str>)
            .map_err(|error| error.to_string())
    }
}

/// Promote a complete download, or resume a draft without overwriting it.
#[tauri::command]
pub async fn edit_watch(
    app: AppHandle,
    edits: State<'_, Edits>,
    token: String,
) -> Result<String, String> {
    let mut active = edits.lock()?;
    let doc = active.get_mut(&token).ok_or("editor closed")?;
    doc.draft
        .activate(&Disk)
        .map_err(|error| error.to_string())?;
    let path = &doc.draft.local;
    let watch = edit::watch(path, DEBOUNCE, move || {
        let _ = app.emit("edit-saved", &token);
    })
    .map_err(|error| error.to_string())?;
    doc.watch = Some(watch);
    Ok(path.to_string_lossy().into_owned())
}

#[derive(Serialize)]
pub struct Snapshot {
    local: String,
    baseline: Option<String>,
}

#[tauri::command]
pub async fn edit_snapshot(
    app: AppHandle,
    edits: State<'_, Edits>,
    token: String,
) -> Result<Snapshot, String> {
    let root = root(&app)?;
    let mut active = edits.lock()?;
    let doc = active.get_mut(&token).ok_or("editor closed")?;
    let local = doc
        .draft
        .snapshot(&Disk, &root)
        .map_err(|error| error.to_string())?;
    Ok(Snapshot {
        local: local.to_string_lossy().into_owned(),
        baseline: doc.draft.baseline.clone(),
    })
}

/// A failed or cancelled save never advances the baseline.
#[tauri::command]
pub async fn edit_finish(
    edits: State<'_, Edits>,
    token: String,
    success: bool,
) -> Result<bool, String> {
    let mut active = edits.lock()?;
    let doc = active.get_mut(&token).ok_or("editor closed")?;
    doc.draft
        .finish(&Disk, success)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn edit_stop(
    edits: State<'_, Edits>,
    token: String,
    discard: bool,
) -> Result<(), String> {
    let mut active = edits.lock()?;
    if let Some(doc) = active.remove(&token) {
        drop(doc.watch);
        doc.draft
            .stop(&Disk, discard)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}
