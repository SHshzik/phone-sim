import { isValidStoryState, type StoryStateV1 } from "./story-execution.ts";
import { GamePackageError, MANIFEST_FILE, type GamePackageV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { detectMediaMimeType, type MediaMimeType } from "./media-content.ts";

export interface GameMediaSource {
  /** Looks up a literal package path in a trusted, local resource index. */
  find(path: string): { readonly url: string; readBytes(): Promise<Uint8Array> } | undefined;
}

type MediaEntry = NonNullable<GamePackageV1["media"]>[number];

export type GameMediaResource = Readonly<MediaEntry & { url: string; mimeType: MediaMimeType }>;

export type LocalImageResource = Readonly<{ url: string; mimeType: MediaMimeType }>;

export interface GameMediaResolver {
  resolveCharacterAvatar(characterId: string): LocalImageResource | undefined;
  resolveContactAvatars(state: StoryStateV1): ReadonlyMap<string, LocalImageResource>;
  resolveSocialAvatar(profileId: string): LocalImageResource | undefined;
  resolve(id: string): GameMediaResource;
  /** Call after a validated resource fails to decode in the viewer. */
  decodeError(id: string): GamePackageError;
}

export async function prepareGameMedia(game: ValidatedGamePackageV1, source: GameMediaSource): Promise<GameMediaResolver> {
  const registry = game.manifest.files.media ?? MANIFEST_FILE;
  const resources = new Map<string, { resource: GameMediaResource; fieldPath: string }>();
  const characterAvatars = new Map<string, LocalImageResource>();
  const contactAvatars = new Map<string, LocalImageResource>();
  const avatars = new Map<string, LocalImageResource>();
  const checkedPaths = new Map<string, LocalImageResource>();

  async function checkImage(path: string, file: string, fieldPath: string, label: string): Promise<LocalImageResource> {
    const checked = checkedPaths.get(path);
    if (checked) return checked;
    const asset = source.find(path);
    if (!asset) {
      throw new GamePackageError("MEDIA_UNREADABLE", file, `${label}: файл отсутствует в пакете.`, fieldPath);
    }
    let bytes: Uint8Array;
    try {
      bytes = await asset.readBytes();
    } catch {
      throw new GamePackageError("MEDIA_UNREADABLE", file, `${label}: не удалось прочитать файл пакета.`, fieldPath);
    }
    const mimeType = detectMediaMimeType(path, bytes);
    if (!mimeType) {
      throw new GamePackageError("INVALID_MEDIA_CONTENT", file,
        `${label}: содержимое повреждено, не соответствует формату или использует неподдерживаемую анимацию.`, fieldPath);
    }
    const resource = Object.freeze({ url: asset.url, mimeType });
    checkedPaths.set(path, resource);
    return resource;
  }

  for (const [index, entry] of (game.media ?? []).entries()) {
    const fieldPath = `/${index}/path`;
    const checked = await checkImage(entry.path, registry, fieldPath, `Медиа «${entry.id}» (${entry.path})`);
    resources.set(entry.id, { resource: Object.freeze({ ...entry, ...checked }), fieldPath });
  }

  for (const [index, { id, avatar_path }] of game.characters.entries()) {
    if (avatar_path === undefined) continue;
    const avatar = await checkImage(avatar_path, game.manifest.files.characters,
      `/${index}/avatar_path`, `Аватар персонажа «${id}» (${avatar_path})`);
    characterAvatars.set(id, avatar);
  }

  for (const [index, { id, avatar_path }] of (game.social?.profiles ?? []).entries()) {
    if (avatar_path === undefined) continue;
    const avatar = await checkImage(avatar_path, game.manifest.files.social ?? MANIFEST_FILE,
      `/profiles/${index}/avatar_path`, `Аватар профиля «${id}» (${avatar_path})`);
    avatars.set(id, avatar);
  }

  for (const [index, { id, avatar_path }] of (game.contacts ?? []).entries()) {
    if (avatar_path === undefined) continue;
    const avatar = await checkImage(avatar_path, game.manifest.files.contacts ?? MANIFEST_FILE,
      `/${index}/avatar_path`, `Аватар контакта «${id}» (${avatar_path})`);
    contactAvatars.set(id, avatar);
  }

  function lookup(id: string) {
    const result = resources.get(id);
    if (!result) throw new GamePackageError("UNKNOWN_MEDIA", registry, `Медиа «${id}» не объявлено.`);
    return result;
  }

  return Object.freeze({
    resolveCharacterAvatar: (characterId: string) => characterAvatars.get(characterId),
    resolveContactAvatars(state: StoryStateV1) {
      const visible = new Map<string, LocalImageResource>();
      if ((contactAvatars.size || characterAvatars.size) && game.contacts && isValidStoryState(game, state)) {
        for (const { id, character_id } of game.contacts) {
          if (!state.contacts.availableContactIds.includes(id)) continue;
          const avatar = contactAvatars.get(id) ?? characterAvatars.get(character_id);
          if (avatar) visible.set(id, avatar);
        }
      }
      return visible;
    },
    resolveSocialAvatar: (profileId: string) => avatars.get(profileId),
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
