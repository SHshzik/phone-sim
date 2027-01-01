import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { mergeStoryMediaReceipts, restoreMediaCollection, type MediaCollectionStateV1 } from "./media-collection.ts";
import { createInitialStoryState, restoreStoryState, type StoryStateV1 } from "./story-execution.ts";

export type GameFontSize = "standard" | "large";
export type PhoneTheme = "light" | "dark" | "compact";
export type ReadingSettings = {
  readonly homeWallpaperId?: string;
  readonly chatWallpaperIds?: Readonly<Record<string, string>>;
  readonly theme?: PhoneTheme;
  readonly fontSize?: GameFontSize;
  readonly language?: string;
  readonly speed: 0.5 | 1 | 2;
  readonly autoReplies: boolean;
  readonly blur: boolean;
  readonly showChoiceConsequences: boolean;
};

const defaultSettings: ReadingSettings = Object.freeze({
  speed: 1, autoReplies: false, blur: true, showChoiceConsequences: false,
});
const saveVersion = 1;

type SaveHeader = { readonly save_version: typeof saveVersion; readonly game_id: string };
type Progress = SaveHeader & { readonly saved_at: string; readonly story: StoryStateV1 };
export type CurrentSave = Progress & { readonly kind: "current" };
export type SlotSave = Progress & { readonly kind: "slot"; readonly slot_id: string };
export type ProfileSave = SaveHeader & {
  readonly kind: "profile";
  readonly collection: MediaCollectionStateV1;
  readonly settings: ReadingSettings;
  readonly readMessageIds: readonly string[];
};
type SaveRecords = { current: CurrentSave; slot: SlotSave; profile: ProfileSave };
type SaveKind = keyof SaveRecords;
export type SaveRecord = SaveRecords[SaveKind];

type SaveErrorCode = "INVALID_JSON" | "INVALID_FIELD" | "UNSUPPORTED_VERSION" | "WRONG_GAME" |
  "WRONG_KIND" | "INCOMPATIBLE_STORY";

export class SaveDataError extends Error {
  readonly code: SaveErrorCode;
  readonly field: string;

  constructor(code: SaveErrorCode, field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = "SaveDataError";
    this.code = code;
    this.field = field;
  }
}

function invalid(field: string, message: string): never {
  throw new SaveDataError("INVALID_FIELD", field, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every((field) => Object.prototype.hasOwnProperty.call(value, field));
}

function collectibleIds(game: ValidatedGamePackageV1): ReadonlySet<string> {
  return new Set((game.media ?? []).filter(({ collectible }) => collectible).map(({ id }) => id));
}

function readStory(game: ValidatedGamePackageV1, story: unknown): StoryStateV1 {
  const fields = ["gameId", "status", "cursor", "storyMinutes", "availableChatIds", "messages"];
  if (isRecord(story)) {
    if (Object.prototype.hasOwnProperty.call(story, "startPointId")) fields.push("startPointId");
    if (Object.prototype.hasOwnProperty.call(story, "playerName")) fields.push("playerName");
    if (Object.prototype.hasOwnProperty.call(story, "messageEvents")) fields.push("messageEvents");
    if (Object.prototype.hasOwnProperty.call(story, "contacts")) fields.push("contacts");
    if (Object.prototype.hasOwnProperty.call(story, "social")) fields.push("social");
    if (Object.prototype.hasOwnProperty.call(story, "variables")) fields.push("variables");
    if (Object.prototype.hasOwnProperty.call(story, "visitedEpisodeIds")) fields.push("visitedEpisodeIds");
  }
  if (!isRecord(story) || !hasFields(story, fields) ||
      !isRecord(story.cursor) || !hasFields(story.cursor, ["episodeId", "commandId"]) ||
      !Array.isArray(story.messages) || !Array.isArray(story.availableChatIds)) {
    invalid("story", "Неверная структура снимка прохождения.");
  }
  if (story.gameId !== game.manifest.id) {
    throw new SaveDataError("WRONG_GAME", "story.gameId", "Снимок прохождения принадлежит другой игре.");
  }
  const restored = restoreStoryState(game, story);
  if (!restored) {
    throw new SaveDataError("INCOMPATIBLE_STORY", "story", "Маршрут, курсор, переменные, состояние контактов, соцсетей, позиции комментариев или исполненная история не соответствуют текущему пакету.");
  }
  return restored;
}

function readSettings(settings: unknown): ReadingSettings {
  const fields = ["speed", "autoReplies", "blur"];
  if (isRecord(settings) && Object.prototype.hasOwnProperty.call(settings, "showChoiceConsequences")) fields.push("showChoiceConsequences");
  if (isRecord(settings) && Object.prototype.hasOwnProperty.call(settings, "language")) fields.push("language");
  if (isRecord(settings) && Object.prototype.hasOwnProperty.call(settings, "theme")) fields.push("theme");
  if (isRecord(settings) && Object.prototype.hasOwnProperty.call(settings, "fontSize")) fields.push("fontSize");
  if (isRecord(settings) && Object.prototype.hasOwnProperty.call(settings, "homeWallpaperId")) fields.push("homeWallpaperId");
  if (isRecord(settings) && Object.prototype.hasOwnProperty.call(settings, "chatWallpaperIds")) fields.push("chatWallpaperIds");
  if (!isRecord(settings) || !hasFields(settings, fields)) invalid("settings", "Неверные поля настроек.");
  const { speed, autoReplies, blur, language, theme, fontSize, homeWallpaperId, chatWallpaperIds, showChoiceConsequences = defaultSettings.showChoiceConsequences } = settings;
  if (speed !== 0.5 && speed !== 1 && speed !== 2) invalid("settings.speed", "Недопустимая скорость сообщений.");
  if (typeof autoReplies !== "boolean") invalid("settings.autoReplies", "Ожидается логическое значение.");
  if (typeof blur !== "boolean") invalid("settings.blur", "Ожидается логическое значение.");
  if (typeof showChoiceConsequences !== "boolean") invalid("settings.showChoiceConsequences", "Ожидается логическое значение.");
  if (fields.includes("language")) {
    if (typeof language !== "string" || !/^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(language)) invalid("settings.language", "Недопустимый язык.");
    try { Intl.getCanonicalLocales(language); } catch { invalid("settings.language", "Недопустимый язык."); }
  }
  if (fields.includes("theme") && theme !== "light" && theme !== "dark" && theme !== "compact") invalid("settings.theme", "Недопустимая тема.");
  if (fields.includes("fontSize") && fontSize !== "standard" && fontSize !== "large") invalid("settings.fontSize", "Недопустимый размер текста.");
  if (fields.includes("homeWallpaperId") && (typeof homeWallpaperId !== "string" || !homeWallpaperId.length)) invalid("settings.homeWallpaperId", "Недопустимый ID медиа.");
  if (fields.includes("chatWallpaperIds") && (!isRecord(chatWallpaperIds) ||
      Object.entries(chatWallpaperIds).some(([chatId, mediaId]) => !chatId.length || typeof mediaId !== "string" || !mediaId.length))) {
    invalid("settings.chatWallpaperIds", "Недопустимый ID переписки или медиа.");
  }
  const normalizedChatWallpapers = isRecord(chatWallpaperIds) && Object.keys(chatWallpaperIds).length
    ? Object.freeze(Object.fromEntries(Object.entries(chatWallpaperIds).sort(([a],[b]) => a.localeCompare(b))) as Record<string, string>)
    : undefined;
  return { speed, autoReplies, blur, showChoiceConsequences, ...(normalizedChatWallpapers === undefined ? {} : { chatWallpaperIds: normalizedChatWallpapers }), ...(typeof homeWallpaperId === "string" ? { homeWallpaperId } : {}), ...(fontSize === "standard" || fontSize === "large" ? { fontSize } : {}), ...(theme === "light" || theme === "dark" || theme === "compact" ? { theme } : {}), ...(typeof language === "string" ? { language } : {}) };
}

const messageIdsByGame = new WeakMap<ValidatedGamePackageV1, ReadonlySet<string>>();

export function getReadableMessageIds(game: ValidatedGamePackageV1): ReadonlySet<string> {
  let ids = messageIdsByGame.get(game);
  if (!ids) {
    const messages = new Set<string>();
    for (const chapter of game.chapters) {
      for (const episode of chapter.episodes) {
        for (const command of episode.commands) {
          if (command.type === "message") messages.add(command.message_id);
          if (command.type === "choice") {
            for (const option of command.options) messages.add(option.message_id);
          }
        }
      }
    }
    ids = messages;
    messageIdsByGame.set(game, ids);
  }
  return ids;
}

function readMessageIds(game: ValidatedGamePackageV1, value: unknown): readonly string[] {
  if (!Array.isArray(value)) invalid("readMessageIds", "Ожидается массив ID прочитанных сообщений.");
  const known = getReadableMessageIds(game);
  const ids = new Set<string>();
  for (const id of value) {
    if (typeof id !== "string" || !known.has(id) || ids.has(id)) {
      invalid("readMessageIds", "Недопустимый или повторный ID прочитанного сообщения.");
    }
    ids.add(id);
  }
  return [...ids];
}

function readTimestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) {
    invalid("saved_at", "Ожидается дата и время в ISO UTC.");
  }
  const millis = Date.parse(value);
  const canonical = value.length === 20 ? value.replace("Z", ".000Z") : value;
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== canonical) {
    invalid("saved_at", "Несуществующая дата или время.");
  }
  return value;
}

function header(game: ValidatedGamePackageV1): SaveHeader {
  return { save_version: saveVersion, game_id: game.manifest.id };
}

function validate<K extends SaveKind>(game: ValidatedGamePackageV1, kind: K, value: unknown): SaveRecords[K];
function validate(game: ValidatedGamePackageV1, kind: SaveKind, value: unknown): SaveRecord {
  if (!isRecord(value)) invalid("$", "Ожидается объект сохранения.");
  if (!Number.isSafeInteger(value.save_version)) invalid("save_version", "Ожидается целая версия сохранения.");
  if (value.save_version !== saveVersion) {
    throw new SaveDataError("UNSUPPORTED_VERSION", "save_version", "Версия сохранения не поддерживается.");
  }
  if (typeof value.game_id !== "string") invalid("game_id", "Ожидается ID игры.");
  if (value.game_id !== game.manifest.id) {
    throw new SaveDataError("WRONG_GAME", "game_id", "Сохранение принадлежит другой игре.");
  }
  if (value.kind !== kind || (kind !== "current" && kind !== "slot" && kind !== "profile")) {
    throw new SaveDataError("WRONG_KIND", "kind", "Неверный вид записи.");
  }

  const common = ["save_version", "game_id", "kind"];
  if (kind === "profile") {
    const fields = [...common, "collection", "settings"];
    const hasReadIds = Object.prototype.hasOwnProperty.call(value, "readMessageIds");
    if (hasReadIds) fields.push("readMessageIds");
    if (!hasFields(value, fields)) invalid("$", "Неверные поля профиля.");
    if (value.collection === undefined) invalid("collection", "Отсутствует состояние коллекции.");
    let collection: MediaCollectionStateV1;
    try {
      collection = restoreMediaCollection(game.manifest.id, collectibleIds(game), value.collection);
    } catch (error) {
      invalid("collection", error instanceof Error ? error.message : "Некорректная коллекция.");
    }
    return {
      ...header(game), kind, collection, settings: readSettings(value.settings),
      readMessageIds: hasReadIds ? readMessageIds(game, value.readMessageIds) : [],
    };
  }

  const fields = [...common, "saved_at", "story"];
  if (kind === "slot") fields.push("slot_id");
  if (!hasFields(value, fields)) invalid("$", "Неверные поля снимка прохождения.");
  const progress = { ...header(game), saved_at: readTimestamp(value.saved_at), story: readStory(game, value.story) };
  if (kind === "current") return { ...progress, kind };
  const id = value.slot_id;
  if (typeof id !== "string" || id.length > 64 || !/^[a-z0-9][a-z0-9_-]*$/.test(id) || /\s/.test(id)) {
    invalid("slot_id", "Ожидается ID из 1–64 строчных латинских букв, цифр, дефисов и подчёркиваний, начиная с буквы или цифры.");
  }
  return { ...progress, kind, slot_id: id };
}

export function createCurrentSave(game: ValidatedGamePackageV1, story: StoryStateV1, savedAt: string): CurrentSave {
  return validate(game, "current", { ...header(game), kind: "current", saved_at: savedAt, story });
}

export function createSlotSave(
  game: ValidatedGamePackageV1, slotId: string, story: StoryStateV1, savedAt: string,
): SlotSave {
  return validate(game, "slot", { ...header(game), kind: "slot", slot_id: slotId, saved_at: savedAt, story });
}

export function createProfileSave(
  game: ValidatedGamePackageV1,
  collection = restoreMediaCollection(game.manifest.id, collectibleIds(game), undefined),
  settings: ReadingSettings = defaultSettings,
  readMessageIds: readonly string[] = [],
): ProfileSave {
  return validate(game, "profile", { ...header(game), kind: "profile", collection, settings, readMessageIds });
}

export function serializeSave(game: ValidatedGamePackageV1, record: SaveRecord): string {
  return JSON.stringify(validate(game, record.kind, record));
}

export function parseSave<K extends SaveKind>(game: ValidatedGamePackageV1, kind: K, json: string): SaveRecords[K] {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new SaveDataError("INVALID_JSON", "$", "Не удалось разобрать JSON сохранения.");
  }
  return validate(game, kind, value);
}

export function restoreSavedSession(
  game: ValidatedGamePackageV1, profile: ProfileSave, progress?: CurrentSave | SlotSave, startPointId?: string, playerName?: string,
): { readonly story: StoryStateV1; readonly profile: ProfileSave } {
  const validatedProfile = validate(game, "profile", profile);
  const story = progress === undefined
    ? createInitialStoryState(game, startPointId, playerName)
    : validate(game, progress.kind, progress).story;
  const collection = mergeStoryMediaReceipts(
    game, story, validatedProfile.collection, collectibleIds(game),
  );
  return { story, profile: { ...validatedProfile, collection } };
}
