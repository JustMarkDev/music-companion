use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior, NSWindowLevel};
use tauri::WebviewWindow;

const OVERLAY_WINDOW_LEVEL: NSWindowLevel = 25;

pub fn start_monitor(window: WebviewWindow) {
    if let Err(error) = apply(&window) {
        eprintln!("[overlay] unable to raise the overlay above other windows: {error}");
    }
}

pub fn apply(window: &WebviewWindow) -> Result<(), String> {
    let window = window.clone();
    let target = window.clone();
    target
        .run_on_main_thread(move || {
            let Ok(handle) = window.ns_window() else {
                eprintln!("[overlay] the overlay has no native window yet");
                return;
            };

            let native: &NSWindow = unsafe { &*handle.cast::<NSWindow>() };
            native.setLevel(OVERLAY_WINDOW_LEVEL);
            native.setCollectionBehavior(
                NSWindowCollectionBehavior::CanJoinAllSpaces
                    | NSWindowCollectionBehavior::FullScreenAuxiliary,
            );
        })
        .map_err(|error| error.to_string())
}
