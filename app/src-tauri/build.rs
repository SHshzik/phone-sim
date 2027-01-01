fn main() {
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "read_save",
            "write_save",
            "list_save_slots",
            "reset_game_progress",
        ]));
    tauri_build::try_build(attributes).expect("failed to build Tauri application metadata");
}
