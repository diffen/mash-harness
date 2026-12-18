//! Desktop shell for mash.
//!
//! The shell starts `mash serve` (Python) and relays JSON lines between the
//! webview and the backend. All mash logic stays in Python. See PROTOCOL.md.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::webview::{NewWindowResponse, WebviewWindowBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, Runtime, State, Url};

mod log;
#[cfg(target_os = "macos")]
mod notifications;
mod speech;
mod phone;

#[derive(Default)]
struct Backend {
    child: Option<Child>,
    /// Lines for the writer thread. Dropping the sender closes the backend stdin.
    writer: Option<mpsc::Sender<String>>,
    generation: u64,
    stderr: Arc<Mutex<VecDeque<String>>>,
}

/// Write lines to the backend stdin on one background thread, in order.
///
/// A pipe write can block if the backend does not read. Thus the main thread
/// only puts the line in a channel. When all senders are dropped, the thread
/// writes the remaining lines and drops stdin. mash serve then stops its
/// workers and exits.
///
/// If a write fails, the backend cannot get more requests. The writer stops
/// that backend. Its stdout reader then sends `backend://exit` with this
/// generation, and the webview rejects the calls that have no reply.
fn spawn_writer(mut stdin: ChildStdin, app: AppHandle, generation: u64) -> mpsc::Sender<String> {
    let (sender, receiver) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        for line in receiver {
            let written = stdin
                .write_all(line.as_bytes())
                .and_then(|_| stdin.write_all(b"\n"))
                .and_then(|_| stdin.flush());
            if let Err(e) = written {
                eprintln!("Cannot send to the mash backend: {e}");
                log::write("app", &format!("Cannot send to backend {generation}: {e}. The app stops this backend."));
                let state = app.state::<Shared>();
                let mut backend = state.lock().unwrap();
                if backend.generation == generation {
                    backend.writer = None;
                    if let Some(child) = backend.child.as_mut() {
                        let _ = child.kill();
                    }
                }
                break;
            }
        }
    });
    sender
}

type Shared = Mutex<Backend>;

/// One output line of a backend. The webview drops lines of a replaced backend.
#[derive(Clone, Serialize)]
struct Message {
    generation: u64,
    line: String,
}

#[derive(Clone, Serialize)]
struct ExitInfo {
    code: Option<i32>,
    stderr: Vec<String>,
    /// The backend that stopped. The webview rejects the calls that it sent to it.
    generation: u64,
}

/// Return the PATH of the user's login shell.
///
/// An app opened from Finder gets a short PATH. The provider tools and Python
/// are often in Homebrew or user directories that only the shell profile adds.
fn login_path() -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut child = Command::new(shell)
        .args(["-ilc", "printf '\\n__MASH_PATH__%s\\n' \"$PATH\""])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let output = child.wait_with_output().ok()?;
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .find_map(|line| line.strip_prefix("__MASH_PATH__").map(str::to_string))
        .filter(|path| !path.is_empty())
}

/// Return the login shell PATH. The shell runs only one time for each app run.
fn cached_login_path() -> Option<String> {
    static PATH: OnceLock<Option<String>> = OnceLock::new();
    PATH.get_or_init(login_path).clone()
}

fn python_name() -> String {
    std::env::var("MASH_PYTHON").unwrap_or_else(|_| "python3".into())
}

/// Return the command that starts `mash serve`.
///
/// Debug builds run the Python package from this repository and offer the
/// offline test provider. Release builds run the bundled zipapp.
/// MASH_PYTHON selects another Python interpreter.
fn backend_command(app: &AppHandle) -> Result<Command, String> {
    let mut command = Command::new(python_name());
    if cfg!(debug_assertions) {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let root = root.canonicalize().map_err(|e| format!("Cannot find the mash source: {e}"))?;
        command
            .args(["-m", "mash", "serve"])
            .env("PYTHONPATH", &root)
            .env("MASH_GUI_TEST_PROVIDER", "1")
            .current_dir(&root);
    } else {
        let zipapp = app
            .path()
            .resource_dir()
            .map_err(|e| format!("Cannot find the app resources: {e}"))?
            .join("mash.pyz");
        command.arg(zipapp).arg("serve");
    }
    Ok(command)
}

/// Start `mash serve` if it does not run, and return its generation. This can
/// block for some seconds (the login shell), so call it from a background thread.
fn spawn_backend(app: &AppHandle, state: &Shared) -> Result<u64, String> {
    // Find the PATH before the lock. backend_send must not wait for the shell.
    let path = cached_login_path();
    let mut command = backend_command(app).inspect_err(|e| log::write("app", e))?;
    let login_path_found = path.is_some();
    if let Some(path) = path {
        command.env("PATH", path);
    }
    let mut backend = state.lock().unwrap();
    if backend.child.is_some() {
        return Ok(backend.generation);
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Cannot start the mash backend with {}: {e}. Install Python 3.11 or later, or set MASH_PYTHON.", python_name()))
        .inspect_err(|e| log::write("app", e))?;
    backend.generation += 1;
    let generation = backend.generation;
    log::write("app", &format!("Backend {generation} started (pid {}): {}", child.id(), describe_command(&command)));
    if !login_path_found {
        log::write("app", "Cannot read the PATH of the login shell. The backend uses the PATH of the app.");
    }
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    backend.writer = child.stdin.take().map(|stdin| spawn_writer(stdin, app.clone(), generation));
    backend.child = Some(child);
    backend.stderr.lock().unwrap().clear();
    let stderr_lines = backend.stderr.clone();
    drop(backend);

    if generation == 1 {
        phone::restore(app.clone());
    }

    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            eprintln!("mash serve: {line}");
            log::write("backend", &line);
            let mut lines = stderr_lines.lock().unwrap();
            lines.push_back(line);
            if lines.len() > 20 {
                lines.pop_front();
            }
        }
    });

    let app = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if phone::route(&app, generation, &line) { continue; }
            let _ = app.emit("backend://message", Message { generation, line });
        }
        // The backend closed its output. Report the exit unless a restart replaced it.
        let state = app.state::<Shared>();
        let mut backend = state.lock().unwrap();
        if backend.generation != generation {
            return;
        }
        let child = backend.child.take();
        backend.writer = None;
        let stderr_lines = backend.stderr.clone();
        drop(backend);
        // Wait for the exit code without the lock.
        let status = child.and_then(|mut c| c.wait().ok());
        let how = status.as_ref().map(log::describe_status).unwrap_or_else(|| "an unknown status".into());
        log::write("app", &format!("Backend {generation} stopped with {how}."));
        let code = status.and_then(|s| s.code());
        let stderr = stderr_lines.lock().unwrap().iter().cloned().collect();
        let _ = app.emit("backend://exit", ExitInfo { code, stderr, generation });
        if status.is_some() { app.state::<phone::Phone>().recover(&app, generation); }
    });
    Ok(generation)
}

/// Stop `mash serve` and wait for it. The wait occurs without the lock.
fn stop_backend(state: &Shared, wait: Duration, reason: &str) {
    let mut backend = state.lock().unwrap();
    let generation = backend.generation;
    backend.generation += 1;
    // Closing stdin tells mash serve to stop its workers and exit.
    backend.writer = None;
    let child = backend.child.take();
    drop(backend);
    if let Some(mut child) = child {
        log::write("app", &format!("Stopping backend {generation} ({reason})."));
        let deadline = Instant::now() + wait;
        while Instant::now() < deadline {
            if let Ok(Some(status)) = child.try_wait() {
                log::write("app", &format!("Backend {generation} stopped with {}.", log::describe_status(&status)));
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
        let _ = child.wait();
        log::write("app", &format!("Backend {generation} did not stop in {} s. The app killed it.", wait.as_secs()));
    }
}

fn describe_command(command: &Command) -> String {
    std::iter::once(command.get_program())
        .chain(command.get_args())
        .map(|part| part.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(" ")
}

// Commands that are not async run on the main thread. Start and restart can
// wait for some seconds, so they run on a blocking thread.

// Each command returns the generation of the backend. The webview uses it to
// reject the calls that a stopped or replaced backend cannot answer.

#[tauri::command]
async fn backend_start(app: AppHandle) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || spawn_backend(&app, &app.state::<Shared>()))
        .await
        .map_err(|e| format!("Cannot start the mash backend: {e}"))?
}

/// Queue one line for the writer thread. This stays on the main thread, so
/// that lines keep their order. It does not wait for the pipe.
#[tauri::command]
fn backend_send(line: String, state: State<Shared>) -> Result<u64, String> {
    let backend = state.lock().unwrap();
    let writer = backend.writer.as_ref().ok_or("The mash backend is not running.")?;
    writer
        .send(line)
        .map_err(|_| "The mash backend is not running.".to_string())?;
    Ok(backend.generation)
}

#[tauri::command]
async fn backend_restart(app: AppHandle) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Shared>();
        let phone = app.state::<phone::Phone>();
        let _guard = phone.restart.lock().unwrap();
        phone.reset();
        stop_backend(&state, Duration::from_secs(15), "restart");
        let generation = spawn_backend(&app, &state)?;
        phone.manual();
        Ok(generation)
    })
    .await
    .map_err(|e| format!("Cannot restart the mash backend: {e}"))?
}

// Log commands for the window.

/// Write an error or a message that the window reports.
#[tauri::command]
fn log_write(level: String, text: String) {
    let level = match level.as_str() {
        "error" | "warning" => level.as_str(),
        _ => "info",
    };
    log::write("window", &format!("{level}: {text}"));
}

#[derive(Serialize)]
struct LogTail {
    path: String,
    text: String,
}

#[tauri::command]
async fn logs_read(lines: Option<usize>) -> Result<LogTail, String> {
    let log = log::global().ok_or("The app has no log.")?;
    let lines = lines.unwrap_or(500).clamp(1, 5000);
    let text = tauri::async_runtime::spawn_blocking(move || log.tail(lines))
        .await
        .map_err(|e| format!("Cannot read the log: {e}"))?;
    Ok(LogTail { path: log.path().display().to_string(), text })
}

/// Show the log file in the file manager.
#[tauri::command]
fn logs_reveal() -> Result<(), String> {
    let log = log::global().ok_or("The app has no log.")?;
    let path = log.path();
    let status = if cfg!(target_os = "macos") && path.exists() {
        Command::new("open").arg("-R").arg(path).status()
    } else if cfg!(target_os = "macos") {
        Command::new("open").arg(path.parent().unwrap_or(path)).status()
    } else {
        Command::new("xdg-open").arg(path.parent().unwrap_or(path)).status()
    };
    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(_) | Err(_) => Err(format!("Cannot open the log folder. The log is {}", path.display())),
    }
}

// Link opening commands and webview navigation guard.

/// Allow only the app root document (for startup and window reload) or
/// `about:blank`. Deny subpaths under `tauri://localhost/`, other hosts,
/// queries, fragments, and external schemes.
fn is_allowed_navigation(url: &Url, dev_url: Option<&Url>, is_dev: bool) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if url.query().is_some() || url.fragment().is_some() {
        return false;
    }
    if !matches!(url.path(), "/" | "" | "/index.html") {
        return false;
    }
    if is_dev {
        if let Some(dev) = dev_url {
            return url.scheme() == dev.scheme()
                && url.host_str() == dev.host_str()
                && url.port_or_known_default() == dev.port_or_known_default();
        }
    }
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost"))
            | ("http", Some("tauri.localhost"))
            | ("https", Some("tauri.localhost"))
    )
}

/// Validate that a URL is an allowed external link (`http`, `https`, or `mailto`).
fn validate_external_url(raw: &str) -> Result<Url, String> {
    if raw.is_empty() || raw.chars().any(|c| c.is_control()) || raw != raw.trim() {
        return Err("Invalid link URL.".into());
    }
    let parsed = Url::parse(raw).map_err(|_| "Invalid link URL.".to_string())?;
    match parsed.scheme() {
        "http" | "https" => {
            if !parsed.has_host() {
                return Err("The web link has no host.".into());
            }
            Ok(parsed)
        }
        "mailto" => {
            if parsed.path().is_empty() && parsed.query().is_none() {
                return Err("The mailto link is empty.".into());
            }
            Ok(parsed)
        }
        _ => Err(format!("Unsupported link scheme: {}.", parsed.scheme())),
    }
}

#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    let parsed = validate_external_url(&url)?;
    let target = parsed.as_str().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let status = if cfg!(target_os = "macos") {
            Command::new("open").arg(&target).status()
        } else {
            Command::new("xdg-open").arg(&target).status()
        };
        match status {
            Ok(s) if s.success() => Ok(()),
            Ok(_) | Err(_) => Err(format!("Cannot open the link: {target}")),
        }
    })
    .await
    .map_err(|e| format!("Cannot open the link: {e}"))?
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EditorKind {
    VsCode,
    Cursor,
    Zed,
    Windsurf,
    Sublime,
}

impl EditorKind {
    fn from_id(id: &str) -> Option<Self> {
        match id {
            "vscode" => Some(Self::VsCode),
            "cursor" => Some(Self::Cursor),
            "zed" => Some(Self::Zed),
            "windsurf" => Some(Self::Windsurf),
            "sublime" => Some(Self::Sublime),
            _ => None,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::VsCode => "Visual Studio Code",
            Self::Cursor => "Cursor",
            Self::Zed => "Zed",
            Self::Windsurf => "Windsurf",
            Self::Sublime => "Sublime Text",
        }
    }

    fn cli_name(self) -> &'static str {
        match self {
            Self::VsCode => "code",
            Self::Cursor => "cursor",
            Self::Zed => "zed",
            Self::Windsurf => "windsurf",
            Self::Sublime => "subl",
        }
    }

    fn macos_bundle_rel_path(self) -> &'static str {
        match self {
            Self::VsCode => "Visual Studio Code.app/Contents/Resources/app/bin/code",
            Self::Cursor => "Cursor.app/Contents/Resources/app/bin/cursor",
            Self::Zed => "Zed.app/Contents/MacOS/cli",
            Self::Windsurf => "Windsurf.app/Contents/Resources/app/bin/windsurf",
            Self::Sublime => "Sublime Text.app/Contents/SharedSupport/bin/subl",
        }
    }

    fn uses_goto_flag(self) -> bool {
        matches!(self, Self::VsCode | Self::Cursor | Self::Windsurf)
    }
}

fn editor_command_args(editor: EditorKind, path: &Path, line: Option<u32>, column: Option<u32>) -> Option<Vec<String>> {
    let raw = path.to_string_lossy().into_owned();
    let line = line.filter(|&n| n > 0);
    let col = column.filter(|&n| n > 0);
    let has_colon = raw.contains(':');

    if editor.uses_goto_flag() {
        // VS Code, Cursor, and Windsurf only parse `:line[:col]` with `--goto`.
        // Without a line target, pass the plain file argument so colons in names stay intact.
        let Some(line) = line else {
            return Some(vec![raw]);
        };
        // With `--goto`, a colon in the file path can be misparsed as `:line[:col]`.
        if has_colon {
            return None;
        }
        let target = match col {
            Some(c) => format!("{raw}:{line}:{c}"),
            None => format!("{raw}:{line}"),
        };
        Some(vec!["--goto".to_string(), target])
    } else {
        // Zed and Sublime Text parse `:line[:col]` on positional arguments even without a flag.
        if has_colon {
            return None;
        }
        let target = match (line, col) {
            (Some(l), Some(c)) => format!("{raw}:{l}:{c}"),
            (Some(l), None) => format!("{raw}:{l}"),
            (None, _) => raw,
        };
        Some(vec![target])
    }
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn find_on_path(name: &str, path_var: Option<&str>) -> Option<PathBuf> {
    let path_str = path_var
        .map(std::ffi::OsString::from)
        .or_else(|| std::env::var_os("PATH"))?;
    for dir in std::env::split_paths(&path_str) {
        let candidate = dir.join(name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn find_editor_binary(editor: EditorKind, path_var: Option<&str>) -> Option<PathBuf> {
    if let Some(found) = find_on_path(editor.cli_name(), path_var) {
        return Some(found);
    }
    if cfg!(target_os = "macos") {
        let rel = editor.macos_bundle_rel_path();
        let system = PathBuf::from("/Applications").join(rel);
        if is_executable_file(&system) {
            return Some(system);
        }
        if let Some(home) = std::env::var_os("HOME") {
            let user = PathBuf::from(home).join("Applications").join(rel);
            if is_executable_file(&user) {
                return Some(user);
            }
        }
    }
    None
}

/// True for directories, macOS app bundles, and non-regular files.
fn is_folder_or_bundle(path: &Path) -> bool {
    if path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
    {
        return true;
    }
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_dir() || !meta.is_file(),
        Err(_) => true,
    }
}

fn reveal_path(path: &Path) -> Result<(), String> {
    let status = if cfg!(target_os = "macos") {
        Command::new("open").arg("-R").arg(path).status()
    } else if path.is_dir() {
        Command::new("xdg-open").arg(path).status()
    } else {
        Command::new("xdg-open").arg(path.parent().unwrap_or(path)).status()
    };
    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(_) | Err(_) => Err(format!("Cannot reveal the file: {}", path.display())),
    }
}

#[derive(Serialize)]
struct OpenLocalResult {
    action: &'static str,
    path: String,
    fallback: Option<String>,
}

fn resolve_existing_local_path(path: &str) -> Result<PathBuf, String> {
    if path.is_empty() || path.contains('\0') {
        return Err("Invalid file path.".into());
    }
    let raw = Path::new(path);
    if !raw.is_absolute() {
        return Err("The file path must be absolute.".into());
    }
    if !raw.exists() {
        return Err(format!("The file does not exist: {path}"));
    }
    Ok(raw.canonicalize().unwrap_or_else(|_| raw.to_path_buf()))
}

fn open_local_file_sync(path: &str, handler: &str, line: Option<u32>, column: Option<u32>) -> Result<OpenLocalResult, String> {
    let canonical = resolve_existing_local_path(path)?;
    let display = canonical.display().to_string();

    if handler == "finder" || is_folder_or_bundle(&canonical) {
        reveal_path(&canonical)?;
        return Ok(OpenLocalResult { action: "finder", path: display, fallback: None });
    }

    let Some(editor) = EditorKind::from_id(handler) else {
        return Err(format!("Unsupported file link handler: {handler}."));
    };

    let Some(args) = editor_command_args(editor, &canonical, line, column) else {
        reveal_path(&canonical)?;
        let fallback = if cfg!(target_os = "macos") {
            format!("Cannot pass this file path safely to {}. Shown in Finder.", editor.label())
        } else {
            format!("Cannot pass this file path safely to {}. Shown in the file manager.", editor.label())
        };
        return Ok(OpenLocalResult { action: "finder", path: display, fallback: Some(fallback) });
    };

    let login_path = cached_login_path();
    let Some(binary) = find_editor_binary(editor, login_path.as_deref()) else {
        reveal_path(&canonical)?;
        let fallback = if cfg!(target_os = "macos") {
            format!("{} is not available. Shown in Finder.", editor.label())
        } else {
            format!("{} is not available. Shown in the file manager.", editor.label())
        };
        return Ok(OpenLocalResult { action: "finder", path: display, fallback: Some(fallback) });
    };

    let mut command = Command::new(&binary);
    command
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(ref path_env) = login_path {
        command.env("PATH", path_env);
    }
    match command.status() {
        Ok(s) if s.success() => Ok(OpenLocalResult { action: "editor", path: display, fallback: None }),
        Ok(_) | Err(_) => {
            reveal_path(&canonical)?;
            let fallback = if cfg!(target_os = "macos") {
                format!("Cannot open with {}. Shown in Finder.", editor.label())
            } else {
                format!("Cannot open with {}. Shown in the file manager.", editor.label())
            };
            Ok(OpenLocalResult { action: "finder", path: display, fallback: Some(fallback) })
        }
    }
}

#[tauri::command]
async fn open_local_file(path: String, handler: String, line: Option<u32>, column: Option<u32>) -> Result<OpenLocalResult, String> {
    tauri::async_runtime::spawn_blocking(move || open_local_file_sync(&path, &handler, line, column))
        .await
        .map_err(|e| format!("Cannot open the file: {e}"))?
}

#[tauri::command]
async fn start_apple_speech_stream(
    app: AppHandle,
    session_id: u64,
) -> Result<speech::AppleSpeechStreamStart, String> {
    tauri::async_runtime::spawn_blocking(move || speech::start_apple_speech_stream(app, session_id))
        .await
        .map_err(|e| format!("Apple Speech Recognition failed: {e}"))?
}

#[tauri::command]
async fn stop_apple_speech_stream(session_id: u64) -> Result<speech::AppleSpeechResult, String> {
    tauri::async_runtime::spawn_blocking(move || speech::stop_apple_speech_stream(session_id))
        .await
        .map_err(|e| format!("Apple Speech Recognition failed: {e}"))?
}

#[tauri::command]
async fn cancel_apple_speech_stream(session_id: u64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || speech::cancel_apple_speech_stream(session_id))
        .await
        .map_err(|e| format!("Apple Speech Recognition failed: {e}"))?;
    Ok(())
}

const FIND_ID: &str = "find";
const PREFERENCES_ID: &str = "preferences";

struct FindMenuItem<R: Runtime>(MenuItem<R>);

#[tauri::command]
fn set_find_enabled<R: Runtime>(app: AppHandle<R>, enabled: bool) -> Result<(), String> {
    app.state::<FindMenuItem<R>>().0.set_enabled(enabled).map_err(|e| e.to_string())
}

// A release can run inside a local copy of mash. Use an explicit Cargo
// feature so that child processes cannot inherit the local build setting.
fn local_build() -> bool {
    cfg!(feature = "local-build")
}

const LOCAL_SUFFIX: &str = " [local build]";

/// The conversation view enables Find when it can receive the menu event.
fn app_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    #[cfg(target_os = "macos")]
    if local_build() {
        // Tauri puts About first in the macOS application menu.
        if let Some(application) = menu.items()?.first().and_then(|item| item.as_submenu()) {
            let package = app.package_info();
            let about = tauri::menu::AboutMetadata {
                name: Some(package.name.clone()),
                version: Some(format!("{}{LOCAL_SUFFIX}", package.version)),
                // Suppress the second copy of the version from CFBundleVersion.
                short_version: Some(String::new()),
                ..Default::default()
            };
            application.remove_at(0)?;
            application.prepend(&PredefinedMenuItem::about(app, None, Some(about))?)?;
        }
    }
    let phone_item = MenuItem::with_id(app, "phone", "Use mash on your phone…", true, None::<&str>)?;
    if let Some(help) = menu.items()?.into_iter().filter_map(|i| i.as_submenu().cloned()).find(|s| s.text().is_ok_and(|t| t=="Help")) {
        help.append(&phone_item)?;
    } else {
        menu.append(&Submenu::with_items(app, "Help", true, &[&phone_item])?)?;
    }
    let find = MenuItem::with_id(app, FIND_ID, "Find…", false, Some("CmdOrCtrl+F"))?;
    app.manage(FindMenuItem(find.clone()));
    let preferences = MenuItem::with_id(app, PREFERENCES_ID, "Preferences…", true, Some("CmdOrCtrl+,"))?;
    for item in menu.items()? {
        if let Some(edit) = item.as_submenu() {
            if edit.text()? == "Edit" {
                edit.append(&PredefinedMenuItem::separator(app)?)?;
                edit.append(&find)?;
                edit.append(&preferences)?;
                return Ok(menu);
            }
        }
    }
    menu.append(&Submenu::with_items(app, "Edit", true, &[&find, &preferences])?)?;
    Ok(menu)
}

/// Open the log, record the start, and write panics to the log.
fn start_log() {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let log = log::init(log::path_in(&home));
    // `tauri dev` restarts and crashes end the app without the quit entry.
    if let Some(line) = log.last_app_line() {
        if !line.contains("] Quit") {
            log.write("app", &format!("The previous app run did not quit normally. Its last app entry: {line}"));
        }
    }
    let build = if local_build() { "local" } else if cfg!(debug_assertions) { "development" } else { "release" };
    log.write(
        "app",
        &format!("Started mash desktop {} ({build} build, pid {}).", env!("CARGO_PKG_VERSION"), std::process::id()),
    );
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let backtrace = std::backtrace::Backtrace::force_capture();
        log::write("app", &format!("Panic: {info}\n{backtrace}"));
        default_hook(info);
    }));
}

pub fn run() {
    if phone::supervisor() { return; }
    start_log();
    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_notification::init());
    #[cfg(target_os = "macos")]
    notifications::install();
    builder
        .manage(Shared::default())
        .manage(phone::Phone::default())
        .on_window_event(|window,event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.state::<phone::Phone>().running() {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .menu(app_menu)
        .on_menu_event(|app, event| {
            if event.id() == "phone" { let _ = app.emit("menu://phone", ()); }
            if event.id() == FIND_ID {
                let _ = app.emit("menu://find", ());
            }
            if event.id() == PREFERENCES_ID {
                let _ = app.emit("menu://preferences", ());
            }
        })
        .setup(|app| {
            let dev_url = app.config().build.dev_url.clone();
            let mut config = app
                .config()
                .app
                .windows
                .first()
                .ok_or("No main window configuration is present.")?
                .clone();
            if local_build() {
                config.title.push_str(LOCAL_SUFFIX);
            }
            WebviewWindowBuilder::from_config(app.handle(), &config)?
                .on_navigation(move |url| {
                    let allowed = is_allowed_navigation(url, dev_url.as_ref(), tauri::is_dev());
                    if !allowed {
                        log::write("app", &format!("Blocked webview navigation to {url}."));
                    }
                    allowed
                })
                .on_new_window(|url, _features| {
                    log::write("app", &format!("Blocked new-window navigation to {url}."));
                    NewWindowResponse::Deny
                })
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os = "macos")]
            notifications::listen_for_clicks,
            #[cfg(target_os = "macos")]
            notifications::show_notification,
            #[cfg(target_os = "macos")]
            notifications::remove_prompt,
            phone::phone_control,
            set_find_enabled,
            backend_start,
            backend_send,
            backend_restart,
            log_write,
            logs_read,
            logs_reveal,
            open_external_url,
            open_local_file,
            start_apple_speech_stream,
            stop_apple_speech_stream,
            cancel_apple_speech_stream
        ])
        .build(tauri::generate_context!())
        .expect("error while building the mash app")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let RunEvent::Ready | RunEvent::Reopen { .. } = event {
                if let Some(window) = app.get_webview_window("main") {
                    extern "C" {
                        fn mash_present_window(window: *mut std::ffi::c_void);
                    }
                    match window.ns_window() {
                        // SAFETY: Tauri delivers these events on the main thread.
                        // AppKit retains the NSWindow for the queued operation.
                        Ok(native) => unsafe { mash_present_window(native) },
                        Err(error) => {
                            log::write("app", &format!("Cannot get the main window: {error}"));
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                }
            }
            if let RunEvent::ExitRequested { ref api, .. } = event {
                use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
                let phone = app.state::<phone::Phone>();
                if phone.running() && !phone.quitting.load(std::sync::atomic::Ordering::Acquire) {
                    api.prevent_exit();
                    let handle = app.clone();
                    app.dialog().message("Quit mash? This ends phone access and stops all active work.")
                        .buttons(MessageDialogButtons::OkCancel).show(move |quit| {
                            if quit {
                                handle.state::<phone::Phone>().quitting.store(true, std::sync::atomic::Ordering::Release);
                                handle.exit(0);
                            }
                        });
                }
            }
            if let RunEvent::Exit = event {
                #[cfg(target_os = "macos")]
                notifications::shutdown();
                let phone = app.state::<phone::Phone>();
                phone.quitting.store(true, std::sync::atomic::Ordering::Release);
                phone.stop();
                speech::cancel_apple_speech_stream(0);
                // Let mash stop the agent sessions and save state before the app exits.
                stop_backend(&app.state::<Shared>(), Duration::from_secs(20), "the app quits");
                log::write("app", &format!("Quit (pid {}).", std::process::id()));
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_guard_allows_only_app_root() {
        let dev = Url::parse("http://127.0.0.1:1421").unwrap();
        // Release mode allows only the app root under tauri://localhost or tauri.localhost.
        assert!(is_allowed_navigation(&Url::parse("tauri://localhost/").unwrap(), None, false));
        assert!(is_allowed_navigation(&Url::parse("tauri://localhost/index.html").unwrap(), None, false));
        assert!(is_allowed_navigation(&Url::parse("about:blank").unwrap(), None, false));
        // Subpaths, other hosts, queries, fragments, and external URLs are denied.
        assert!(!is_allowed_navigation(&Url::parse("tauri://localhost/gui/src/App.tsx").unwrap(), None, false));
        assert!(!is_allowed_navigation(&Url::parse("tauri://localhost/Users/a/file.ts").unwrap(), None, false));
        assert!(!is_allowed_navigation(&Url::parse("tauri://example.com/").unwrap(), None, false));
        assert!(!is_allowed_navigation(&Url::parse("tauri://localhost/#turn-1").unwrap(), None, false));
        assert!(!is_allowed_navigation(&Url::parse("tauri://localhost/?q=1").unwrap(), None, false));
        assert!(!is_allowed_navigation(&Url::parse("https://example.com/").unwrap(), None, false));
        assert!(!is_allowed_navigation(&Url::parse("file:///tmp/a.ts").unwrap(), None, false));
        // Development mode allows only the configured devUrl root (including custom ports like 1421).
        assert!(is_allowed_navigation(&Url::parse("http://127.0.0.1:1421/").unwrap(), Some(&dev), true));
        assert!(!is_allowed_navigation(&Url::parse("http://127.0.0.1:1421/gui/src/App.tsx").unwrap(), Some(&dev), true));
        assert!(!is_allowed_navigation(&Url::parse("http://127.0.0.1:1420/").unwrap(), Some(&dev), true));
        assert!(!is_allowed_navigation(&Url::parse("https://example.com/").unwrap(), Some(&dev), true));
    }

    #[test]
    fn tauri_is_dev_selects_matching_initial_url() {
        let dev = Url::parse("http://127.0.0.1:1420").unwrap();
        if tauri::is_dev() {
            assert!(is_allowed_navigation(&Url::parse("http://127.0.0.1:1420/").unwrap(), Some(&dev), tauri::is_dev()));
            assert!(!is_allowed_navigation(&Url::parse("tauri://localhost/").unwrap(), Some(&dev), tauri::is_dev()));
        } else {
            assert!(is_allowed_navigation(&Url::parse("tauri://localhost/").unwrap(), Some(&dev), tauri::is_dev()));
            assert!(!is_allowed_navigation(&Url::parse("http://127.0.0.1:1420/").unwrap(), Some(&dev), tauri::is_dev()));
        }
    }

    #[test]
    fn external_url_validation_allows_only_http_https_mailto() {
        assert!(validate_external_url("https://example.com/docs?a=1#b").is_ok());
        assert!(validate_external_url("http://127.0.0.1:8080/test").is_ok());
        assert!(validate_external_url("mailto:user@example.com").is_ok());
        assert!(validate_external_url("file:///tmp/a.ts").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("data:text/html,hi").is_err());
        assert!(validate_external_url("//example.com/path").is_err());
        assert!(validate_external_url("mailto:").is_err());
        assert!(validate_external_url("https://example.com/\nfoo").is_err());
        assert!(validate_external_url("").is_err());
    }

    #[test]
    fn editor_args_format_line_and_column_without_shell() {
        let p = Path::new("/tmp/my project/a file.ts");
        assert_eq!(editor_command_args(EditorKind::VsCode, p, None, None), Some(vec!["/tmp/my project/a file.ts".into()]));
        assert_eq!(editor_command_args(EditorKind::Cursor, p, Some(42), None), Some(vec!["--goto".into(), "/tmp/my project/a file.ts:42".into()]));
        assert_eq!(editor_command_args(EditorKind::Windsurf, p, Some(42), Some(7)), Some(vec!["--goto".into(), "/tmp/my project/a file.ts:42:7".into()]));
        assert_eq!(editor_command_args(EditorKind::Zed, p, None, None), Some(vec!["/tmp/my project/a file.ts".into()]));
        assert_eq!(editor_command_args(EditorKind::Zed, p, Some(10), None), Some(vec!["/tmp/my project/a file.ts:10".into()]));
        assert_eq!(editor_command_args(EditorKind::Sublime, p, Some(10), Some(3)), Some(vec!["/tmp/my project/a file.ts:10:3".into()]));

        // Paths containing colons: plain file arg works for --goto editors without a line jump,
        // while line-jump syntax or positional-line editors fall back to Finder (None).
        let colon = Path::new("/tmp/report:2026");
        assert_eq!(editor_command_args(EditorKind::VsCode, colon, None, None), Some(vec!["/tmp/report:2026".into()]));
        assert_eq!(editor_command_args(EditorKind::Cursor, colon, None, None), Some(vec!["/tmp/report:2026".into()]));
        assert_eq!(editor_command_args(EditorKind::Windsurf, colon, None, None), Some(vec!["/tmp/report:2026".into()]));
        assert_eq!(editor_command_args(EditorKind::VsCode, colon, Some(15), None), None);
        assert_eq!(editor_command_args(EditorKind::Cursor, colon, Some(15), Some(2)), None);
        assert_eq!(editor_command_args(EditorKind::Zed, colon, None, None), None);
        assert_eq!(editor_command_args(EditorKind::Sublime, colon, Some(15), None), None);
    }

    #[test]
    fn folders_and_app_bundles_are_detected() {
        assert!(is_folder_or_bundle(Path::new("/Applications/Safari.app")));
        assert!(is_folder_or_bundle(Path::new("/tmp/Fake.APP")));
        assert!(is_folder_or_bundle(Path::new("/tmp")));
        assert!(open_local_file_sync("relative/path.ts", "finder", None, None).is_err());
        assert!(open_local_file_sync("/nonexistent/mash-link-test-xyz", "finder", None, None).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_preserves_symlink_parent_traversal() {
        use std::os::unix::fs::symlink;
        let base = std::env::temp_dir().join(format!("mash-link-symlink-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let workspace = base.join("workspace");
        let other = base.join("other");
        let nested = other.join("nested");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(workspace.join("note.md"), "workspace").unwrap();
        std::fs::write(other.join("note.md"), "other").unwrap();
        symlink(&nested, workspace.join("alias")).unwrap();

        let input = format!("{}/alias/../note.md", workspace.display());
        let resolved = resolve_existing_local_path(&input).unwrap();
        assert_eq!(resolved, other.join("note.md").canonicalize().unwrap());

        let _ = std::fs::remove_dir_all(&base);
    }
}
