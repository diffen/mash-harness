//! Native macOS notifications. The delegate can receive a click before the
//! webview has loaded the project list. Keep the last selection until then.
use std::ffi::{c_char, CStr, CString};
use std::sync::Mutex;
use tauri::ipc::Channel;

extern "C" {
    fn mash_notifications_install(
        click: extern "C" fn(*const c_char),
        error: extern "C" fn(*const c_char),
    );
    fn mash_notification_show(
        id: u32,
        conversation: *const c_char,
        title: *const c_char,
        body: *const c_char,
        sound: bool,
        prompt: bool,
    );
    fn mash_notification_remove(id: u32);
    fn mash_notifications_shutdown();
}

struct Clicks {
    listener: Option<Channel<String>>,
    pending: Option<String>,
}

static CLICKS: Mutex<Clicks> = Mutex::new(Clicks {
    listener: None,
    pending: None,
});

extern "C" fn error(message: *const c_char) {
    // SAFETY: the delegate keeps the UTF-8 string alive during this call.
    let message = unsafe { CStr::from_ptr(message) };
    crate::log::write("notifications", &message.to_string_lossy());
}

extern "C" fn clicked(value: *const c_char) {
    // SAFETY: copy the conversation ID before the delegate returns.
    let id = unsafe { CStr::from_ptr(value) }
        .to_string_lossy()
        .into_owned();
    let listener = {
        let mut clicks = CLICKS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(listener) = clicks.listener.clone() else {
            clicks.pending = Some(id);
            return;
        };
        listener
    };
    if listener.send(id).is_err() {
        crate::log::write(
            "notifications",
            "Cannot open the conversation from the notification.",
        );
    }
}

pub fn install() {
    // SAFETY: both callbacks live for the lifetime of the application.
    unsafe { mash_notifications_install(clicked, error) };
}

#[tauri::command]
pub fn listen_for_clicks(listener: Channel<String>) -> Result<(), String> {
    let pending = {
        let mut clicks = CLICKS.lock().unwrap_or_else(|e| e.into_inner());
        clicks.listener = Some(listener.clone());
        clicks.pending.take()
    };
    if let Some(id) = pending {
        listener.send(id).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn show_notification(
    app: tauri::AppHandle,
    id: u32,
    conversation: String,
    title: String,
    body: String,
    sound: bool,
    prompt: bool,
) -> Result<(), String> {
    let [conversation, title, body] =
        [conversation, title, body].map(|text| CString::new(text.replace('\0', "�")).unwrap());
    // The main queue owns the table of live prompt identifiers.
    app.run_on_main_thread(move || {
        // SAFETY: the native function copies the strings before it returns.
        unsafe {
            mash_notification_show(
                id,
                conversation.as_ptr(),
                title.as_ptr(),
                body.as_ptr(),
                sound,
                prompt,
            );
        }
    })
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remove_prompt(app: tauri::AppHandle, id: u32) -> Result<(), String> {
    app.run_on_main_thread(move || unsafe { mash_notification_remove(id) })
        .map_err(|e| e.to_string())
}

pub fn shutdown() {
    unsafe { mash_notifications_shutdown() };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use tauri::ipc::InvokeResponseBody;

    #[test]
    fn the_first_click_can_start_mash_and_later_clicks_go_to_the_same_window() {
        clicked(CString::new("first").unwrap().as_ptr());
        let (send, receive) = mpsc::channel();
        let channel = Channel::new(move |body| {
            let InvokeResponseBody::Json(value) = body else { panic!("Expected a conversation ID") };
            send.send(serde_json::from_str::<String>(&value).unwrap())
                .unwrap();
            Ok(())
        });
        listen_for_clicks(channel).unwrap();
        clicked(CString::new("second").unwrap().as_ptr());
        assert_eq!(receive.try_recv().unwrap(), "first");
        assert_eq!(receive.try_recv().unwrap(), "second");
        assert!(receive.try_recv().is_err());
    }
}
