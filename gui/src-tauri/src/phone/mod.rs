//! Only the desktop shell can approve or revoke a phone.
mod network;
mod socket;
use axum::{
    extract::{State, WebSocketUpgrade},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use p256::elliptic_curve::rand_core::{OsRng, RngCore};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    net::TcpListener,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::Url;
use tauri::{AppHandle, Manager};
use tokio::sync::{broadcast, oneshot, Notify, Semaphore};

fn err<T: std::fmt::Debug>(_: T) -> String {
    "failed".into()
}

// Restrict diagnostics to local setup. Socket errors may contain private data.
#[track_caller]
fn setup_error<T: std::fmt::Debug>(cause: T) -> String {
    let site = std::panic::Location::caller();
    crate::log::write("phone", &format!("Setup failed at {site}: {cause:?}"));
    "failed".into()
}
fn ensure(condition: bool, message: &str) -> Result<(), String> {
    if condition {
        Ok(())
    } else {
        Err(message.into())
    }
}
fn string(v: &Value) -> Result<&str, String> {
    v.as_str().filter(|s| !s.is_empty()).ok_or("failed".into())
}
fn nonce() -> String {
    let mut bytes = [0; 32];
    OsRng.fill_bytes(&mut bytes);
    B64.encode(bytes)
}
fn load(path: &Path) -> Value {
    fs::read(path)
        .ok()
        .and_then(|v| serde_json::from_slice(&v).ok())
        .unwrap_or_default()
}
fn save(path: &Path, value: &Value) -> Result<(), String> {
    let tmp = path.with_extension(nonce());
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(setup_error)?;
    file.write_all(value.to_string().as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(setup_error)?;
    fs::rename(tmp, path).map_err(setup_error)
}
#[derive(Default)]
pub struct Phone {
    active: Mutex<Option<Arc<Service>>>,
    setup: Mutex<Setup>,
    wake: Notify,
    pending: Mutex<HashMap<String, (u64, oneshot::Sender<Value>)>>,
    recovery: AtomicBool,
    pub restart: Mutex<()>,
    pub quitting: AtomicBool,
}

#[derive(Default)]
struct Setup {
    // Some while starting or reconnecting. Keep the last failure for Preferences.
    restoring: Option<String>,
    delay: u64,
}

impl Setup {
    fn cancel(&mut self) {
        self.restoring = None;
        self.delay = 0;
    }

    fn retry(&mut self, reason: String) {
        self.restoring = Some(reason);
        self.delay = (self.delay * 2).clamp(2, 60);
    }

    fn interrupted(&mut self, saved: &Value, quitting: bool, reason: String) {
        if !quitting && should_restore(saved) {
            self.retry(reason);
        } else {
            self.cancel();
        }
    }
}

struct Enrollment {
    id: String,
    until: Instant,
    pending: Option<Value>,
    attempts: u8,
    owner: String,
}
struct Ticket {
    last: Instant,
    node: String,
    key: String,
}
struct Service {
    app: AppHandle,
    dir: PathBuf,
    identity: Value,
    qr: String,
    binding: Value,
    session: String,
    paired: Mutex<Value>,
    enrollment: Mutex<Option<Enrollment>>,
    enabled: AtomicBool,
    stopped: AtomicBool,
    ready: AtomicBool,
    sockets: Arc<Semaphore>,
    checks: Semaphore,
    events: broadcast::Sender<Value>,
    known: Mutex<HashSet<String>>,
    tickets: Mutex<HashMap<String, Ticket>>,
    vapid: String,
}

fn devices(saved: &Value) -> Vec<Value> {
    saved["devices"]
        .as_object()
        .into_iter()
        .flat_map(|m| m.iter())
        .map(|(id, d)| json!({"id":id,"name":d["name"]}))
        .collect()
}

fn pairing(owner: &Value) -> Result<Enrollment, String> {
    Ok(Enrollment {
        id: nonce(),
        owner: string(owner)?.to_owned(),
        attempts: 0,
        until: Instant::now() + Duration::from_secs(120),
        pending: None,
    })
}

impl Service {
    fn expire(&self) {
        let mut window = self.enrollment.lock().unwrap();
        if window.as_ref().is_some_and(|e| e.until <= Instant::now()) {
            *window = None;
            let _ = self.events.send(json!({"pairingEnded":true}));
            if !self.enabled.load(Ordering::Acquire) {
                self.stop();
            }
        }
    }
    fn off(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
    fn stop(&self) {
        if !self.stopped.swap(true, Ordering::AcqRel) {
            self.tickets.lock().unwrap().clear();
            let _ = self.events.send(Value::Null);
            crate::log::write("phone", "Access stopped.");
        }
    }
    fn connected(&self) {
        let state = self.app.state::<Phone>();
        let mut setup = state.setup.lock().unwrap();
        if !self.off() {
            setup.cancel();
            self.ready.store(true, Ordering::Release);
        }
    }

    // Only the network monitor and the listener report unexpected stops. A
    // deliberate stop sets stopped first, so neither can undo Turn off.
    fn interrupted(&self, reason: String) {
        let state = self.app.state::<Phone>();
        let mut setup = state.setup.lock().unwrap();
        if self.off() {
            return;
        }
        self.stop();
        setup.interrupted(
            &load(&self.dir.join("devices.json")),
            state.quitting.load(Ordering::Acquire),
            reason,
        );
        state.wake.notify_one();
    }

    fn generation(&self) -> u64 {
        self.app.state::<crate::Shared>().lock().unwrap().generation
    }
    fn origin(&self) -> String {
        format!("https://{}:8443", self.identity["host"].as_str().unwrap())
    }
    fn state(&self) -> Value {
        let enrollment = self.enrollment.lock().unwrap();
        let pending = enrollment.as_ref().and_then(|e| e.pending.as_ref());
        let ready = self.ready.load(Ordering::Acquire);
        let qr = (ready && pending.is_none()).then_some(&self.qr);
        let seconds = enrollment.as_ref().map(|e| {
            e.until
                .saturating_duration_since(Instant::now())
                .as_millis()
                .div_ceil(1000)
        });
        json!({"running":!self.off(),"ready":ready,"devices":devices(&self.paired.lock().unwrap()),
        "pairingSeconds":seconds,
        "pairing":enrollment.is_some(),"phrase":pending.map(|p| &p["phrase"]),
        "phone":pending.map(|p| &p["name"]),"origin":self.origin(),"qr":qr})
    }
}

impl Phone {
    fn live(&self) -> Option<Arc<Service>> {
        self.active.lock().unwrap().clone().filter(|s| !s.off())
    }
    pub fn running(&self) -> bool {
        self.live().is_some()
    }
    pub fn stop(&self) {
        if let Some(s) = self.active.lock().unwrap().take() {
            s.stop()
        }
        self.wake.notify_one();
    }
    pub fn reset(&self) {
        self.pending.lock().unwrap().clear();
        if let Some(s) = self.live() {
            s.tickets.lock().unwrap().clear();
            s.known.lock().unwrap().clear();
            let _ = s.events.send(Value::Null);
        }
    }
    pub fn recover(&self, app: &AppHandle, gen: u64) {
        let _lock = self.restart.lock().unwrap();
        if app.state::<crate::Shared>().lock().unwrap().generation != gen {
            return;
        }
        self.reset();
        if self.running()
            && !self.quitting.load(Ordering::Acquire)
            && app.state::<crate::Shared>().lock().unwrap().generation == gen
            && !self.recovery.swap(true, Ordering::AcqRel)
        {
            if let Ok(generation) = crate::spawn_backend(app, &app.state::<crate::Shared>()) {
                use tauri::Emitter;
                let _ = app.emit(
                    "backend://message",
                    crate::Message {
                        generation,
                        line: "{}".into(),
                    },
                );
            }
        }
    }
    pub fn manual(&self) {
        self.recovery.store(false, Ordering::Release)
    }
}

pub fn route(app: &AppHandle, generation: u64, line: &str) -> bool {
    let state = app.state::<Phone>();
    if !line.contains("phone:") && !state.running() {
        return false;
    }
    let Ok(msg)=serde_json::from_str::<Value>(line) else{return false};
    if let Some(id) = msg["id"].as_str().filter(|s| s.starts_with("phone:")) {
        if let Some((g, tx)) = state.pending.lock().unwrap().remove(id) {
            if g == generation {
                let _ = tx.send(msg);
            }
        }
        return true;
    }
    if let Some(service) = state.live() {
        if msg["method"].is_string() && service.generation() == generation {
            socket::notify(&service, &msg);
        }
    }
    false
}

async fn rpc(
    app: &AppHandle,
    generation: u64,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let id = format!("phone:{}", nonce());
    let line = json!({"id":id,"method":method,"params":params}).to_string();
    let (tx, rx) = oneshot::channel();
    let state = app.state::<Phone>();
    {
        let backend = app.state::<crate::Shared>();
        let backend = backend.lock().unwrap();
        ensure(backend.generation == generation, "Backend changed.")?;
        let writer = backend.writer.as_ref().ok_or("Backend stopped.")?;
        let mut pending = state.pending.lock().unwrap();
        ensure(pending.len() < 24, "Busy.")?;
        pending.insert(id.clone(), (generation, tx));
        if writer.send(line).is_err() {
            pending.remove(&id);
            return Err("Backend stopped.".into());
        }
    }
    let result = tokio::time::timeout(Duration::from_secs(120), rx).await;
    state.pending.lock().unwrap().remove(&id);
    let mut msg = result.map_err(err)?.map_err(err)?;
    ensure(
        msg.get("result").is_some(),
        "Check the current state on the Mac.",
    )?;
    Ok(msg["result"].take())
}

// Retain old approvals. Drop obsolete metadata on the next normal save.
fn load_devices(record: &Path) -> Value {
    let mut saved = load(record);
    if let Some(devices) = saved.get_mut("devices").and_then(Value::as_object_mut) {
        for device in devices.values_mut().filter_map(Value::as_object_mut) {
            device.remove("passkey");
        }
    }
    saved
}

fn should_restore(saved: &Value) -> bool {
    matches!(saved.get("disabled"), None | Some(Value::Bool(false)))
        && saved["devices"].as_object().is_some_and(|devices| {
            devices
                .iter()
                .any(|(id, device)| !id.is_empty() && string(&device["key"]).is_ok())
        })
}

fn inactive(record: &Path, setup: &Setup) -> Value {
    json!({"running":false,"devices":devices(&load(record)),
        "restoring":setup.restoring.is_some(),"failure":setup.restoring})
}

fn set_disabled(record: &Path, saved: &mut Value, disabled: bool) -> Result<(), String> {
    if !devices(saved).is_empty() && saved["disabled"] != disabled {
        saved["disabled"] = json!(disabled);
        save(record, saved)?;
    }
    Ok(())
}

// One task per desktop launch. While idle it waits for a notification, even
// if the first phone is paired long after the desktop started.
pub fn restore(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Ok(dir) = app.path().app_data_dir().map_err(setup_error) else { return };
        let state = app.state::<Phone>();
        {
            let mut setup = state.setup.lock().unwrap();
            if should_restore(&load(&dir.join("phone/devices.json"))) && !state.running() {
                setup.restoring = Some(String::new());
            }
        }
        while !state.quitting.load(Ordering::Acquire) {
            let delay = {
                let setup = state.setup.lock().unwrap();
                setup
                    .restoring
                    .as_ref()
                    .filter(|_| !state.running())
                    .map(|_| setup.delay)
            };
            let Some(seconds) = delay else {
                state.wake.notified().await;
                continue;
            };
            if seconds > 0 {
                tokio::select! {
                    _ = state.wake.notified() => continue,
                    _ = tokio::time::sleep(Duration::from_secs(seconds)) => {}
                }
            }
            // The monitor clears the delay only after Serve verifies the route.
            if let Err(reason) = phone_control(app.clone(), "restore".into(), Value::Null).await {
                let mut setup = state.setup.lock().unwrap();
                if setup.restoring.is_some() {
                    setup.retry(reason);
                }
            }
        }
    });
}

fn remove_device(record: &Path, saved: &Value, id: &str) -> Result<Value, String> {
    let mut next = saved.clone();
    ensure(
        next["devices"]
            .as_object_mut()
            .and_then(|d| d.remove(id))
            .is_some(),
        "Unknown phone.",
    )?;
    if devices(&next).is_empty() {
        fs::remove_file(record).map_err(setup_error)?;
    } else {
        save(record, &next)?;
    }
    Ok(next)
}

#[tauri::command]
pub async fn phone_control(
    app: AppHandle,
    action: String,
    options: Value,
) -> Result<Value, String> {
    ensure(
        !app.state::<Phone>().quitting.load(Ordering::Acquire),
        "closing",
    )?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(setup_error)?
        .join("phone");
    let mut backend = Value::Null;
    if action == "start" || action == "restore" {
        let generation = app.state::<crate::Shared>().lock().unwrap().generation;
        backend = rpc(&app, generation, "hello", Value::Null)
            .await
            .map_err(|_| "starting")?;
        ensure(
            backend["protocol"] == 11 && backend["features"]["phone_projects"] == true,
            "incompatible",
        )?;
    }
    tauri::async_runtime::spawn_blocking(move || control(&app, &action, options, dir, backend))
        .await
        .map_err(setup_error)?
}

fn control(
    app: &AppHandle,
    action: &str,
    options: Value,
    dir: PathBuf,
    backend: Value,
) -> Result<Value, String> {
    let state = app.state::<Phone>();
    let mut setup = state.setup.lock().unwrap();
    // Never upgrade a previous folder-limited registration to full access.
    let record = dir.join("devices.json");
    if action == "off" {
        setup.cancel();
        state.stop();
        let mut saved = load_devices(&record);
        if record.try_exists().map_err(|_| "saveOff")? {
            ensure(saved["devices"].is_object(), "saveOff")?;
            set_disabled(&record, &mut saved, true).map_err(|_| "saveOff")?;
        }
        return Ok(inactive(&record, &setup));
    }
    if action == "forget" {
        let id = string(&options["id"])?;
        if let Some(s) = state.live() {
            let mut saved = s.paired.lock().unwrap();
            *saved = remove_device(&record, &saved, id)?;
            s.tickets.lock().unwrap().retain(|_, t| t.node != id);
            let _ = s.events.send(json!({ "revoked": id }));
            if devices(&saved).is_empty() {
                s.stop();
            }
        } else {
            remove_device(&record, &load_devices(&record), id)?;
        }
        if !record.exists() {
            setup.cancel();
            state.wake.notify_one();
        }
        crate::log::write("phone", "Pairing revoked.");
    }
    if action == "status" || action == "forget" {
        let Some(service) = state.live() else { return Ok(inactive(&record, &setup)); };
        let mut status = service.state();
        if let Some(reason) = &setup.restoring {
            status["restoring"] = json!(true);
            status["failure"] = json!(reason);
        }
        return Ok(status);
    }
    if action == "cancel" && !state.running() {
        return Ok(inactive(&record, &setup));
    }
    if action == "start" || action == "restore" {
        ensure(!state.quitting.load(Ordering::Acquire), "closing")?;
        if let Some(service) = state.live() {
            return Ok(service.state());
        }
        let mut saved = load_devices(&record);
        // Turn off or Remove can complete while the hello request is pending.
        if action == "restore" && (setup.restoring.is_none() || !should_restore(&saved)) {
            setup.cancel();
            state.wake.notify_one();
            return Ok(inactive(&record, &setup));
        }
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .map_err(setup_error)?;
        let marker = dir.join("route.json");
        let info = network::inspect(&marker)?;
        // inspect requires an empty Serve and Funnel configuration.
        if marker.exists() {
            fs::remove_file(marker).map_err(setup_error)?;
        }
        let identity = network::identity(&info);
        let host = string(&identity["host"])?;
        let origin = Url::parse(&format!("https://{host}:8443")).map_err(setup_error)?;
        let binding = json!({"network":identity,"state":backend["state_dir"]});
        ensure(!record.exists() || saved["binding"] == binding, "binding")?;
        let vapid = saved["vapid"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(nonce);
        let enabled = !devices(&saved).is_empty();
        let enrollment = if enabled {
            if action == "start" {
                set_disabled(&record, &mut saved, false)?;
            }
            None
        } else {
            ensure(
                info["phones"].as_array().is_some_and(|v| !v.is_empty()),
                "phone",
            )?;
            Some(pairing(&options["owner"])?)
        };
        let saved = if enabled {
            saved
        } else {
            json!({"binding":binding,"vapid":vapid,"devices":{}})
        };
        let code =
            qrcode::QrCode::new(origin.origin().ascii_serialization()).map_err(setup_error)?;
        let qr = format!(
            "data:image/svg+xml;base64,{}",
            base64::engine::general_purpose::STANDARD
                .encode(code.render::<qrcode::render::svg::Color>().build())
        );
        let service = Arc::new(Service {
            qr,
            app: app.clone(),
            identity,
            binding,
            dir,
            session: nonce(),
            vapid,
            paired: Mutex::new(saved),
            enrollment: Mutex::new(enrollment),
            enabled: enabled.into(),
            stopped: false.into(),
            ready: false.into(),
            sockets: Arc::new(Semaphore::new(3)),
            checks: Semaphore::new(6),
            events: broadcast::channel(128).0,
            known: Mutex::default(),
            tickets: Mutex::default(),
        });
        let listener = TcpListener::bind("127.0.0.1:0").map_err(setup_error)?;
        listener.set_nonblocking(true).map_err(setup_error)?;
        network::start(&service, &listener)?;
        *state.active.lock().unwrap() = Some(service.clone());
        let s = service.clone();
        tauri::async_runtime::spawn(async move {
            let result = async {
                let listener = tokio::net::TcpListener::from_std(listener)?;
                let router = Router::new()
                    .route("/phone/browser", post(browser))
                    .route("/phone/v1", get(upgrade))
                    .fallback(get(asset))
                    .with_state(s.clone());
                let watch = s.clone();
                axum::serve(listener, router)
                    .with_graceful_shutdown(async move {
                        while !watch.off() {
                            watch.expire();
                            tokio::time::sleep(Duration::from_millis(200)).await;
                        }
                        watch.stop();
                    })
                    .await
            }
            .await;
            if let Err(cause) = result {
                s.interrupted(setup_error(cause));
            } else {
                s.interrupted("disconnected".into());
            }
        });
        return Ok(service.state());
    }
    let s = state.live().ok_or("disconnected")?;
    {
        let mut window = s.enrollment.lock().unwrap();
        match action {
            "pair" => {
                ensure(window.is_none(), "Pairing already started.")?;
                *window = Some(pairing(&options["owner"])?);
                let _ = s.events.send(json!({"pairingStarted":true}));
            }
            "cancel" | "deny" => {
                if action == "deny" || window.as_ref().is_some_and(|w| w.owner == options["owner"])
                {
                    *window = None;
                    let _ = s.events.send(json!({"pairingEnded":true}));
                    if !s.enabled.load(Ordering::Acquire) {
                        s.stop();
                    }
                }
            }
            "approve" => {
                let e = window.as_ref().ok_or("expired")?;
                let pending = e.pending.as_ref().ok_or("compare")?;
                ensure(
                    e.until > Instant::now() && string(&options["phrase"])? == pending["phrase"],
                    "compare",
                )?;
                let id = string(&pending["id"])?;
                let mut saved = s.paired.lock().unwrap();
                ensure(
                    saved["devices"][id].is_null(),
                    "This phone already has access.",
                )?;
                let mut next = saved.clone();
                next["devices"][id] = json!({"name":pending["name"],"key":pending["key"]});
                save(&record, &next)?;
                *saved = next;
                s.enabled.store(true, Ordering::Release);
                let _ = s
                    .events
                    .send(json!({"pairingEnded":true,"approved":pending["proof"]}));
                *window = None;
                crate::log::write("phone", "Phone approved.");
            }
            _ => return Err("Unknown phone action.".into()),
        }
    }
    Ok(s.state())
}

const COOKIE: &str = "__Host-mash-browser";

// Only the digest crosses into the socket code and the saved device record.
fn browser_binding(headers: &HeaderMap) -> Option<String> {
    use sha2::{Digest, Sha256};
    let mut binding = None;
    for header in headers.get_all("cookie") {
        for field in header.to_str().ok()?.split(';') {
            let Some((COOKIE, value)) = field.trim().split_once('=') else { continue };
            if binding.is_some() || value.len() != 43 || B64.decode(value).ok()?.len() != 32 {
                return None;
            }
            binding = Some(format!(
                "browser:{}",
                B64.encode(Sha256::digest(value.as_bytes()))
            ));
        }
    }
    binding
}

fn new_browser() -> Response {
    let cookie = format!(
        "{COOKIE}={}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=31536000",
        nonce()
    );
    (
        StatusCode::NO_CONTENT,
        [
            ("set-cookie", cookie.as_str()),
            ("cache-control", "no-store"),
        ],
    )
        .into_response()
}

// A browser without IndexedDB needs a private browser identifier before it
// requests approval. Never replace the binding of an approved phone here.
async fn browser(State(s): State<Arc<Service>>, h: HeaderMap) -> Response {
    let Ok(_permit) = s.checks.try_acquire() else { return StatusCode::TOO_MANY_REQUESTS.into_response() };
    let Ok(ip) = network::headers(&h, &s.identity, true) else { return StatusCode::FORBIDDEN.into_response() };
    let Ok(phone) = network::verify(s.identity.clone(), ip).await else { return StatusCode::FORBIDDEN.into_response() };
    let Ok(id) = string(&phone["id"]) else { return StatusCode::FORBIDDEN.into_response() };
    let window = s.enrollment.lock().unwrap();
    if s.off()
        || !window
            .as_ref()
            .is_some_and(|e| e.until > Instant::now() && e.pending.is_none())
        || !s.paired.lock().unwrap()["devices"][id].is_null()
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    new_browser()
}

async fn upgrade(State(s): State<Arc<Service>>, h: HeaderMap, ws: WebSocketUpgrade) -> Response {
    let Ok(ip)=network::headers(&h,&s.identity,true) else{return StatusCode::FORBIDDEN.into_response()};
    let Ok(permit)=s.sockets.clone().try_acquire_owned() else{return StatusCode::TOO_MANY_REQUESTS.into_response()};
    let Ok(phone)=network::verify(s.identity.clone(),ip).await else{return StatusCode::FORBIDDEN.into_response()};
    if s.off() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let binding = browser_binding(&h);
    ws.max_message_size(65536)
        .max_frame_size(65536)
        .on_upgrade(move |socket| async move {
            let _ = socket::serve(s.clone(), ip, phone, binding, socket).await;
            drop(permit);
        })
}
async fn asset(State(s): State<Arc<Service>>, uri: Uri, h: HeaderMap) -> Response {
    let Ok(_permit)=s.checks.try_acquire() else{return StatusCode::TOO_MANY_REQUESTS.into_response()};
    let Ok(ip)=network::headers(&h,&s.identity,false) else{return StatusCode::FORBIDDEN.into_response()};
    if s.off() || network::verify(s.identity.clone(), ip).await.is_err() || s.off() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let policy=format!("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' wss://{}:8443; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",s.identity["host"].as_str().unwrap());
    let (mime, data): (&str, &[u8]) = match uri.path() {
        "/"=>{("text/html; charset=utf-8",include_bytes!("../../../phone/index.html"))},
        "/app.js"=>("text/javascript",include_bytes!("../../../phone/app.js")),
        "/markdown.js"=>("text/javascript",include_bytes!(concat!(env!("OUT_DIR"),"/markdown.js"))),
        "/sw.js"=>("text/javascript",include_bytes!("../../../phone/sw.js")),
        "/phone.css"=>("text/css",include_bytes!(concat!(env!("OUT_DIR"),"/phone.css"))),
        "/icon.png"=>("image/png",include_bytes!("../../icons/128x128@2x.png")),
        "/manifest.webmanifest"=>("application/manifest+json",br#"{"name":"mash","short_name":"mash","start_url":"/","display":"standalone","icons":[{"src":"/icon.png","sizes":"256x256","type":"image/png"}]}"#),
        _=>return StatusCode::NOT_FOUND.into_response()
    };
    (
        [
            ("content-type", mime),
            ("cache-control", "no-store"),
            ("x-content-type-options", "nosniff"),
            ("referrer-policy", "no-referrer"),
            (
                "permissions-policy",
                "microphone=(), camera=(), geolocation=()",
            ),
            ("content-security-policy", policy.as_str()),
        ],
        data,
    )
        .into_response()
}

pub fn supervisor() -> bool {
    let args: Vec<_> = std::env::args().collect();
    if args.get(1).is_none_or(|x| x != "--phone-supervisor") {
        return false;
    }
    if let Some(port) = args.get(2).and_then(|v| v.parse().ok()) {
        network::supervise(port)
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phone_styles_embed_provider_icons() {
        // The phone service has no route for individual icon files.
        let css = include_str!(concat!(env!("OUT_DIR"), "/phone.css"));
        assert!(!css.contains("icons/"));
        assert_eq!(css.matches("data:image/svg+xml").count(), 6);
    }

    #[test]
    fn recover_after_interruption_only_when_access_is_enabled() {
        let mut setup = Setup::default();
        let mut saved = json!({"devices":{"a":{"key":"a"}}});
        for seconds in [2, 4, 8, 16, 32, 60, 60] {
            setup.interrupted(&saved, false, "busy".into());
            assert_eq!(setup.delay, seconds);
            assert_eq!(setup.restoring.as_deref(), Some("busy"));
        }
        setup.cancel(); // The route became ready.
        setup.interrupted(&saved, false, "disconnected".into());
        assert_eq!(setup.delay, 2);
        setup.interrupted(&saved, true, "busy".into());
        assert!(setup.restoring.is_none());
        saved["disabled"] = json!(true);
        setup.interrupted(&saved, false, "busy".into());
        assert!(setup.restoring.is_none());
        saved["disabled"] = json!(false);
        saved["devices"] = json!({});
        setup.interrupted(&saved, false, "busy".into());
        assert!(setup.restoring.is_none());
    }

    #[test]
    fn restore_only_approved_phones_unless_turned_off() {
        let dir = std::env::temp_dir().join(nonce());
        fs::create_dir(&dir).unwrap();
        let record = dir.join("devices.json");
        assert!(!should_restore(&load(&record)));
        assert!(!should_restore(&json!({"devices":{}})));
        assert!(!should_restore(&json!({"key":"old","scope":[]})));
        assert!(!should_restore(&json!({"devices":{"a":{"name":"Phone"}}})));
        let mut saved = json!({"devices":{
            "a":{"name":"Phone","key":"a","passkey":{}},
            "b":{"name":"Tablet","key":"b"}
        }});
        save(&record, &saved).unwrap();
        assert!(should_restore(
            &json!({"devices":{"a":saved["devices"]["a"]}})
        ));
        assert!(should_restore(
            &json!({"devices":{"b":saved["devices"]["b"]}})
        ));
        saved = load_devices(&record);
        assert_eq!(saved["devices"]["a"], json!({"name":"Phone","key":"a"}));
        assert!(should_restore(&saved));
        set_disabled(&record, &mut saved, true).unwrap();
        assert!(!should_restore(&load(&record)));
        let mut one = remove_device(&record, &load(&record), "a").unwrap();
        assert!(!should_restore(&load(&record)));
        set_disabled(&record, &mut one, false).unwrap();
        assert!(should_restore(&load(&record)));
        remove_device(&record, &load(&record), "b").unwrap();
        assert!(!should_restore(&load(&record)));
        fs::remove_dir(dir).unwrap();
    }
    #[test]
    fn keep_each_registration_separate() {
        let dir = std::env::temp_dir().join(nonce());
        fs::create_dir(&dir).unwrap();
        let record = dir.join("devices.json");
        assert!(devices(&json!({"key":"old","scope":[]})).is_empty());
        let saved = json!({"binding":{"state":"local"},"devices":{
            "a":{"name":"Phone","key":"secret-a","push":"a"},
            "b":{"name":"Phone","key":"secret-b","push":"b"}
        }});
        save(&record, &saved).unwrap();
        assert!(remove_device(&record, &saved, "unknown").is_err());
        assert_eq!(load(&record), saved);
        let remaining = remove_device(&record, &saved, "a").unwrap();
        assert_eq!(load(&record), remaining);
        assert_eq!(devices(&remaining), vec![json!({"name":"Phone","id":"b"})]);
        assert_eq!(remaining["devices"]["b"], saved["devices"]["b"]);
        remove_device(&record, &remaining, "b").unwrap();
        assert!(!record.exists());
        fs::remove_dir(dir).unwrap();
    }
}
