import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import type { StoryMessageV1, StoryStateV1 } from "./story-execution.ts";
import { getSubscribedSocialMediaIds } from "./story-social.ts";

export type MediaCollectionStateV1 = {
  readonly gameId: string;
  readonly openedMediaIds: readonly string[];
};

export function restoreMediaCollection(
  gameId: string,
  collectibleIds: ReadonlySet<string>,
  snapshot: unknown,
): MediaCollectionStateV1 {
  if (snapshot === undefined) return collectionState(gameId, []);
  if (!snapshot || typeof snapshot !== "object" || !("gameId" in snapshot) ||
      !("openedMediaIds" in snapshot) || !Array.isArray(snapshot.openedMediaIds) ||
      Object.keys(snapshot).length !== 2) {
    throw new Error("Некорректное состояние коллекции.");
  }
  if (snapshot.gameId !== gameId) throw new Error("Коллекция принадлежит другой игре.");
  const ids = new Set<string>();
  for (const id of snapshot.openedMediaIds) {
    if (typeof id !== "string" || !collectibleIds.has(id) || ids.has(id)) {
      throw new Error("Недопустимый или повторный ID в коллекции.");
    }
    ids.add(id);
  }
  return collectionState(gameId, [...ids]);
}

function collectionState(gameId: string, ids: string[]): MediaCollectionStateV1 {
  return Object.freeze({ gameId, openedMediaIds: Object.freeze(ids) });
}

/** Merges receipts from a validated snapshot or its newly applied step. */
export function mergeStoryMediaReceipts(
  game: ValidatedGamePackageV1,
  story: StoryStateV1,
  collection: MediaCollectionStateV1,
  collectibleIds: ReadonlySet<string>,
  messages: readonly StoryMessageV1[] = story.messages,
): MediaCollectionStateV1 {
  const received = messages.flatMap(({ sender_id, media_id }) =>
    media_id !== undefined && sender_id !== game.manifest.player_character_id ? [media_id] : []);
  if (story.social.subscribedProfileIds.length > 0) {
    for (const id of getSubscribedSocialMediaIds(game.social, story.social)) received.push(id);
  }
  if (received.length === 0) return collection;
  const opened = new Set([...collection.openedMediaIds, ...received.filter((id) => collectibleIds.has(id))]);
  return opened.size === collection.openedMediaIds.length
    ? collection
    : collectionState(collection.gameId, [...opened]);
}
