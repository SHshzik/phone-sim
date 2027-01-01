import { invoke } from "@tauri-apps/api/core";
import { createSaveRepository, type SaveRepository } from "./save-repository.ts";

export function createTauriSaveRepository(): SaveRepository {
  return createSaveRepository({
    read: (address) => invoke("read_save", { address }),
    write: (address, json) => invoke("write_save", { address, json }),
    listSlots: (gameId) => invoke("list_save_slots", { gameId }),
    resetProgress: (gameId, profileJson, currentJson) => invoke("reset_game_progress", { gameId, profileJson, currentJson }),
  });
}
