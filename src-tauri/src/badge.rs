//! Unread badge on the Windows taskbar button.
//!
//! `Window::set_badge_count` does nothing on Windows; the taskbar only takes
//! an overlay icon. Windows drops that overlay whenever it creates the button
//! anew (window hidden to the tray and shown again, Explorer restarted), so
//! the last badge is kept here and applied again on `TaskbarButtonCreated`.

#[cfg(windows)]
mod imp {
    use std::sync::{Mutex, OnceLock};

    use tauri::{image::Image, AppHandle, Manager};
    use windows::core::w;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::RegisterWindowMessageW;

    struct Badge {
        rgba: Vec<u8>,
        size: u32,
    }

    static BADGE: Mutex<Option<Badge>> = Mutex::new(None);
    static APP: OnceLock<AppHandle> = OnceLock::new();
    static BUTTON_CREATED: OnceLock<u32> = OnceLock::new();

    fn apply(app: &AppHandle) -> Result<(), String> {
        let window = app
            .get_webview_window("main")
            .ok_or_else(|| "Main window not found".to_string())?;
        // The lock is released before the call, which waits for the main thread.
        let icon = BADGE
            .lock()
            .unwrap()
            .as_ref()
            .map(|b| Image::new_owned(b.rgba.clone(), b.size, b.size));
        window.set_overlay_icon(icon).map_err(|e| e.to_string())
    }

    pub fn set(app: &AppHandle, rgba: Vec<u8>, size: u32) -> Result<(), String> {
        let badge = if rgba.is_empty() {
            None
        } else if size > 0 && size <= 256 && rgba.len() == (size * size * 4) as usize {
            Some(Badge { rgba, size })
        } else {
            return Err("Badge pixels do not match the badge size".to_string());
        };
        *BADGE.lock().unwrap() = badge;
        apply(app)
    }

    unsafe extern "system" fn subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        if BUTTON_CREATED.get() == Some(&msg) {
            // Not from inside the window procedure: the call goes through the
            // event loop this message is being handled on.
            std::thread::spawn(|| {
                if let Some(app) = APP.get() {
                    if let Err(e) = apply(app) {
                        log::warn!("[badge] could not restore the taskbar badge: {e}");
                    }
                }
            });
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    /// Watch the main window for a new taskbar button. Call on the main thread.
    pub fn init(app: &AppHandle) {
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        let hwnd = match window.hwnd() {
            Ok(h) => HWND(h.0),
            Err(e) => {
                log::warn!("[badge] no window handle: {e}");
                return;
            }
        };
        let _ = APP.set(app.clone());
        unsafe {
            let _ = BUTTON_CREATED.set(RegisterWindowMessageW(w!("TaskbarButtonCreated")));
            if !SetWindowSubclass(hwnd, Some(subclass_proc), 1, 0).as_bool() {
                log::warn!("[badge] could not watch for a new taskbar button");
            }
        }
    }
}

/// Show `rgba` (`size` × `size` pixels) on the main window's taskbar button;
/// an empty `rgba` removes the badge. Does nothing outside Windows.
#[tauri::command]
pub async fn set_taskbar_badge(app: tauri::AppHandle, rgba: Vec<u8>, size: u32) -> Result<(), String> {
    #[cfg(windows)]
    {
        imp::set(&app, rgba, size)
    }
    #[cfg(not(windows))]
    {
        let _ = (app, rgba, size);
        Ok(())
    }
}

#[cfg(windows)]
pub use imp::init;
