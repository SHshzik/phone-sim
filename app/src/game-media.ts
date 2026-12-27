import { GamePackageError, MANIFEST_FILE, type GamePackageV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { detectMediaMimeType, type MediaMimeType } from "./media-content.ts";

export interface GameMediaSource {
  /** Looks up a literal package path in a trusted, local resource index. */
  find(path: string): { readonly url: string; readBytes(): Promise<Uint8Array> } | undefined;
}

type MediaEntry = NonNullable<GamePackageV1["media"]>[number];

export type GameMediaResource = Readonly<MediaEntry & { url: string; mimeType: MediaMimeType }>;

export interface GameMediaResolver {
  resolve(id: string): GameMediaResource;
  /** Call after a validated resource fails to decode in the viewer. */
  decodeError(id: string): GamePackageError;
}

export async function prepareGameMedia(game: ValidatedGamePackageV1, source: GameMediaSource): Promise<GameMediaResolver> {
  const registry = game.manifest.files.media ?? MANIFEST_FILE;
  const resources = new Map<string, { resource: GameMediaResource; fieldPath: string }>();
  const checkedPaths = new Map<string, { url: string; mimeType: MediaMimeType }>();

  for (const [index, entry] of (game.media ?? []).entries()) {
    const fieldPath = `/${index}/path`;
    const label = `Медиа «${entry.id}» (${entry.path})`;
    let checked = checkedPaths.get(entry.path);
    if (!checked) {
      const asset = source.find(entry.path);
      if (!asset) {
        throw new GamePackageError("MEDIA_UNREADABLE", registry, `${label}: файл отсутствует в пакете.`, fieldPath);
      }
      let bytes: Uint8Array;
      try {
        bytes = await asset.readBytes();
      } catch {
        throw new GamePackageError("MEDIA_UNREADABLE", registry, `${label}: не удалось прочитать файл пакета.`, fieldPath);
      }
      const mimeType = detectMediaMimeType(entry.path, bytes);
      if (!mimeType) {
        throw new GamePackageError("INVALID_MEDIA_CONTENT", registry,
          `${label}: содержимое повреждено, не соответствует формату или использует неподдерживаемую анимацию.`, fieldPath);
      }
      checked = { url: asset.url, mimeType };
      checkedPaths.set(entry.path, checked);
    }
    resources.set(entry.id, { resource: Object.freeze({ ...entry, ...checked }), fieldPath });
  }

  function lookup(id: string) {
    const result = resources.get(id);
    if (!result) throw new GamePackageError("UNKNOWN_MEDIA", registry, `Медиа «${id}» не объявлено.`);
    return result;
  }

  return Object.freeze({
    resolve(id: string) {
      return lookup(id).resource;
    },
    decodeError(id: string) {
      const { resource, fieldPath } = lookup(id);
      return new GamePackageError("MEDIA_DECODE_FAILED", registry,
        `Медиа «${id}» (${resource.path}): не удалось отобразить изображение.`, fieldPath);
    },
  });
}
