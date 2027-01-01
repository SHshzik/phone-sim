import type { ValidatedGamePackageV1 } from "../game-package-validation.ts";
import {
  parseSave, SaveDataError, serializeSave, type CurrentSave, type ProfileSave, type SlotSave,
} from "../save-data.ts";

type SaveByKind = { current: CurrentSave; profile: ProfileSave; slot: SlotSave };
type SaveKind = keyof SaveByKind;
export type SaveAddress = {
  [Kind in SaveKind]: { readonly gameId: string; readonly kind: Kind } &
    (Kind extends "slot" ? { readonly slotId: string } : { readonly slotId?: never });
}[SaveKind];

export interface SaveTransport {
  read(address: SaveAddress): Promise<string | null>;
  write(address: SaveAddress, json: string): Promise<void>;
  listSlots(gameId: string): Promise<readonly string[]>;
  /** Atomic replacement of one game, including removal of all manual slots. */
  resetProgress?(gameId: string, profileJson: string, currentJson: string): Promise<void>;
}

export interface SaveRepository {
  read<K extends SaveKind>(game: ValidatedGamePackageV1, address: SaveAddress & { readonly kind: K }): Promise<SaveByKind[K] | null>;
  write<K extends SaveKind>(game: ValidatedGamePackageV1, address: SaveAddress & { readonly kind: K }, record: SaveByKind[NoInfer<K>]): Promise<void>;
  listSlots(gameId: string): Promise<readonly string[]>;
  resetProgress(game: ValidatedGamePackageV1, profile: ProfileSave, current: CurrentSave): Promise<void>;
}

export class SaveRepositoryError extends Error {
  readonly cause: unknown;
  readonly code: string;
  readonly field: string | undefined;
  readonly operation: "read" | "write" | "listSlots" | "resetProgress";
  readonly address: SaveAddress | { readonly gameId: string };

  constructor(operation: SaveRepositoryError["operation"], address: SaveRepositoryError["address"], cause: unknown) {
    const details = cause instanceof SaveDataError ? cause : transportError(cause);
    const location = "kind" in address ? [address.gameId, address.kind, address.slotId].filter(Boolean).join("/") : address.gameId;
    super(`${operation} (${location}): ${details.message}`);
    this.cause = cause;
    this.name = "SaveRepositoryError";
    this.operation = operation;
    this.address = address;
    this.code = details.code;
    this.field = details.field;
  }
}

function transportError(cause: unknown) {
  if (typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string" &&
      "message" in cause && typeof cause.message === "string") {
    return { code: cause.code, message: cause.message, field: "field" in cause && typeof cause.field === "string" ? cause.field : undefined };
  }
  return { code: "IO", field: undefined, message: cause instanceof Error ? cause.message : String(cause) };
}

function checkGame(game: ValidatedGamePackageV1, address: SaveAddress) {
  if (address.gameId !== game.manifest.id) {
    throw new SaveDataError("WRONG_GAME", "game_id", "Адрес сохранения принадлежит другой игре.");
  }
}

function checkRecord(address: SaveAddress, record: SaveByKind[keyof SaveByKind]) {
  if (address.kind !== record.kind) throw new SaveDataError("WRONG_KIND", "kind", "Вид записи не совпадает с адресом.");
  if (address.kind === "slot" && record.kind === "slot" && address.slotId !== record.slot_id) {
    throw new SaveDataError("INVALID_FIELD", "slot_id", "ID слота не совпадает с адресом.");
  }
}

export function createSaveRepository(transport: SaveTransport): SaveRepository {
  return {
    async read<K extends SaveKind>(game: ValidatedGamePackageV1, address: SaveAddress & { readonly kind: K }) {
      try {
        checkGame(game, address);
        const json = await transport.read(address);
        if (json === null) return null;
        const record = parseSave<K>(game, address.kind, json);
        checkRecord(address, record);
        return record;
      } catch (error) {
        throw new SaveRepositoryError("read", address, error);
      }
    },
    async write(game, address, record) {
      try {
        checkGame(game, address);
        checkRecord(address, record);
        await transport.write(address, serializeSave(game, record));
      } catch (error) {
        throw new SaveRepositoryError("write", address, error);
      }
    },
    async resetProgress(game, profile, current) {
      const gameId = game.manifest.id;
      try {
        if (!transport.resetProgress) throw new Error("Платформа не поддерживает атомарный сброс прогресса.");
        checkRecord({ gameId, kind: "profile" }, profile);
        checkRecord({ gameId, kind: "current" }, current);
        const profileJson = serializeSave(game, profile);
        const currentJson = serializeSave(game, current);
        await transport.resetProgress(gameId, profileJson, currentJson);
      } catch (error) {
        throw new SaveRepositoryError("resetProgress", { gameId }, error);
      }
    },
    async listSlots(gameId) {
      try {
        return await transport.listSlots(gameId);
      } catch (error) {
        throw new SaveRepositoryError("listSlots", { gameId }, error);
      }
    },
  };
}
