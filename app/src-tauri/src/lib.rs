#[cfg(any(target_os = "linux", target_os = "android"))]
mod save_commands;
#[cfg(any(target_os = "linux", target_os = "android"))]
mod save_storage;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_store::Builder::default().build());
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        save_commands::read_save,
        save_commands::write_save,
        save_commands::list_save_slots,
        save_commands::reset_game_progress,
    ]);
    builder
        .run(tauri::generate_context!())
        .expect("error while running T-001");
}
