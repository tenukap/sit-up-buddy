// The window starts hidden (visible: false in tauri.conf.json). The frontend
// (src/window-mode.js) sizes and places it for setup mode, then shows it, so it
// never flashes at a default position first.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
