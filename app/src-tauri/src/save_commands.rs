use crate::save_storage::{Address, SaveStorage, StorageError};
use tauri::{AppHandle, Manager};

fn storage(app: &AppHandle) -> Result<SaveStorage, StorageError> {
    app.path()
        .app_data_dir()
        .map(SaveStorage::new)
        .map_err(|error| StorageError::io("Каталог данных приложения", error))
}

#[tauri::command]
pub(crate) async fn read_save(
    app: AppHandle,
    address: Address,
) -> Result<Option<String>, StorageError> {
    storage(&app)?.read(&address)
}

#[tauri::command]
pub(crate) async fn write_save(
    app: AppHandle,
    address: Address,
    json: String,
) -> Result<(), StorageError> {
    storage(&app)?.write(&address, &json)
}

#[tauri::command]
pub(crate) async fn list_save_slots(
    app: AppHandle,
    game_id: String,
) -> Result<Vec<String>, StorageError> {
    storage(&app)?.list_slots(&game_id)
}

#[tauri::command]
pub(crate) async fn reset_game_progress(
    app: AppHandle,
    game_id: String,
    profile_json: String,
    current_json: String,
) -> Result<(), StorageError> {
    storage(&app)?.reset_progress(&game_id, &profile_json, &current_json)
}
