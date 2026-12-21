// In release builds the app starts and stops the bundled Python server
// (sidecar.rs). In dev, run `python server.py` by hand as before.
#[cfg(not(debug_assertions))]
mod sidecar;

// The window starts hidden (visible: false in tauri.conf.json). The frontend
// (src/window-mode.js) sizes and places it for setup mode, then shows it, so it
// never flashes at a default position first.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // Logs to stdout and to ~/Library/Logs/<identifier>/ on macOS.
        .plugin(tauri_plugin_log::Builder::new().build())
        .setup(|_app| {
            #[cfg(not(debug_assertions))]
            sidecar::start(_app);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|_app_handle, _event| {
        #[cfg(not(debug_assertions))]
        if let tauri::RunEvent::Exit = _event {
            sidecar::stop(_app_handle);
        }
    });
}
