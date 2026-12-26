import { isTauri } from "@tauri-apps/api/core";
import { load } from "@tauri-apps/plugin-store";
import type { Progress } from "../story.ts";

export interface Storage {
  read(key: "progress" | "collection"): Promise<unknown>;
  write(key: "progress" | "collection", value: Progress | string[]): Promise<void>;
}

export function memoryStorage(): Storage {
  const values = new Map<string, unknown>();
  return {
    async read(key) { return values.get(key); },
    async write(key, value) { values.set(key, value); },
  };
}

export async function openStorage(): Promise<Storage> {
  if (!isTauri()) return memoryStorage();
  const progress = await load("progress.json", { autoSave: false });
  const collection = await load("collection.json", { autoSave: false });
  return {
    async read(key) {
      return (key === "progress" ? progress : collection).get(key);
    },
    async write(key, value) {
      const store = key === "progress" ? progress : collection;
      await store.set(key, value);
      await store.save();
    },
  };
}
