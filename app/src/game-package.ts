import type { ErrorObject, ValidateFunction } from "ajv";
import {
  validateCharacters,
  validateChats,
  validateEpisode,
  validateManifest,
  validateMedia,
  validateContacts,
  validateSocial,
  validateVariables,
} from "./game-v1-validators.js";
import { isStoryStartDate } from "./story-calendar.ts";

export const MANIFEST_FILE = "game.json";
const FORMAT_VERSION = 1;

export type Language = string;
export type TranslationDictionary = Readonly<Record<string, string>>;

export type GameManifestV1 = {
  format_version: typeof FORMAT_VERSION;
  id: string;
  title: string;
  base_language?: Language;
  translations?: { language: Language; file: string }[];
  player_character_id: string;
  allow_player_name?: boolean;
  start_episode_id: string;
  start_time?: string;
  start_date?: string;
  initial_chat_ids?: string[];
  start_points?: StartPointV1[];
  files: { characters: string; chats: string; media?: string; variables?: string; social?: string; contacts?: string };
  chapters: { id: string; episodes: { id: string; file: string }[] }[];
};

/** An author-declared, independent entry. No prior commands are replayed. */
export type StartPointV1 = {
  id: string;
  title: string;
  chapter_id: string;
  episode_id: string;
  advance_minutes?: number;
  initial_chat_ids?: string[];
  unlock_contact_ids?: string[];
  variable_overrides?: { variable_id: string; value: VariableV1["initial_value"] }[];
};

export type CharacterV1 = { id: string; display_name: string; avatar_path?: string };
export type ChatV1 = { id: string; title: string; member_ids: string[] };
export type MediaV1 = {
  id: string;
  kind: "image" | "gif";
  path: string;
  collectible?: boolean;
  gallery_group?: string;
  nsfw?: boolean;
};

export type ContactLinkV1 = Readonly<{ id: string; initially_revealed: boolean } & (
  | { type: "chat"; chat_id: string }
  | { type: "social_profile"; app_id: string; profile_id: string }
)>;
export type ContactV1 = Readonly<{
  id: string;
  character_id: string;
  description: string;
  avatar_path?: string;
  initially_available: boolean;
  links?: readonly ContactLinkV1[];
}>;

export type SocialAppV1 = Readonly<{ id: string; display_name: string }>;
export type SocialProfileV1 = Readonly<{
  id: string;
  app_id: string;
  handle: string;
  display_name: string;
  description?: string;
  character_id?: string;
  avatar_path?: string;
  initially_available: boolean;
}>;
export type SocialCommentV1 = Readonly<{ id: string; profile_id: string; text: string }>;
export type SocialCommentOptionV1 = Readonly<{ id: string; text: string; next_node_id?: string }>;
export type SocialCommentStoryNodeV1 = Readonly<{
  id: string;
  replies: readonly SocialCommentV1[];
  options?: readonly SocialCommentOptionV1[];
}>;
export type SocialCommentStoryV1 = Readonly<{ nodes: readonly SocialCommentStoryNodeV1[] }>;
export type SocialPollV1 = Readonly<{ question: string; options: readonly Readonly<{ id: string; text: string; npc_votes: number }>[] }>;
export type SocialPostV1 = Readonly<{
  id: string;
  profile_id: string;
  text?: string;
  media_ids: readonly string[];
  initially_published: boolean;
  comments?: readonly SocialCommentV1[];
  comment_options?: readonly SocialCommentOptionV1[];
  comment_story?: SocialCommentStoryV1;
  poll?: SocialPollV1;
}>;
export type SocialRegistryV1 = Readonly<{
  apps: readonly SocialAppV1[];
  profiles: readonly SocialProfileV1[];
  posts: readonly SocialPostV1[];
}>;

export type ForwardedBlockV1 = Readonly<{ source?: string; messages: readonly Readonly<{ id: string; author: string; text: string }>[] }>;

export type MessageCommandV1 = {
  id: string;
  type: "message";
  message_id: string;
  chat_id: string;
  sender_id: string;
  condition?: VariableConditionV1;
  delay_ms?: number;
  advance_minutes?: number;
} & ({ text: string; media_id?: never; forwarded?: ForwardedBlockV1 } | { text?: string; media_id: string; forwarded?: ForwardedBlockV1 } | { text?: string; media_id?: never; forwarded: ForwardedBlockV1 });

export type VariableV1 = { id: string } & (
  | { type: "boolean"; initial_value: boolean }
  | { type: "number"; initial_value: number }
  | { type: "string"; initial_value: string }
);

export type VariableEffectV1 = { variable_id: string } & (
  | { op: "set"; value: boolean | number | string }
  | { op: "add"; value: number }
);

export type ChoiceOptionV1 = {
  id: string;
  message_id: string;
  text: string;
  forwarded?: ForwardedBlockV1;
  effects?: readonly Readonly<VariableEffectV1>[];
  consequence_hint?: string;
};

export type PollOptionV1 = {
  id: string;
  text: string;
  consequence_hint?: string;
  vote_effects?: readonly Readonly<VariableEffectV1>[];
  winner_effects?: readonly Readonly<VariableEffectV1>[];
};

export type PollCommandV1 = {
  id: string;
  type: "poll";
  message_id: string;
  chat_id: string;
  sender_id: string;
  question: string;
  advance_minutes?: number;
  options: PollOptionV1[];
  npc_votes: { character_id: string; option_id: string }[];
  tie_break_order: string[];
};

export type ChoiceCommandV1 = {
  id: string;
  type: "choice";
  chat_id: string;
  options: ChoiceOptionV1[];
  advance_minutes?: number;
};

export type AdvanceTimeCommandV1 = {
  id: string;
  type: "advance_time";
  minutes: number;
};

export type UnlockChatCommandV1 = {
  id: string;
  type: "unlock_chat";
  chat_id: string;
};

export type UpdateVariablesCommandV1 = {
  id: string;
  type: "update_variables";
  effects: readonly [Readonly<VariableEffectV1>, ...Readonly<VariableEffectV1>[]];
};

export type VariableConditionV1 = { variable_id: string } & (
  | { op: "eq" | "ne"; value: VariableV1["initial_value"] }
  | { op: "lt" | "lte" | "gt" | "gte"; value: number }
);

export type LocalStoryConditionV1 = { app_id: string; post_id: string } & (
  | { type: "local_comment_selected"; node_id?: string; option_id: string }
  | { type: "local_story_completed" }
  | { type: "local_poll_selected" | "local_poll_winner"; option_id: string }
);

export type BranchCommandV1 = {
  id: string;
  type: "branch";
  condition: VariableConditionV1 | LocalStoryConditionV1;
  then_episode_id: string;
  else_episode_id: string;
};

export type GotoEpisodeCommandV1 = {
  id: string;
  type: "goto_episode";
  target_episode_id: string;
};

export type EndStoryCommandV1 = { id: string; type: "end_story" };
export type StoryTransferCommandV1 = BranchCommandV1 | GotoEpisodeCommandV1 | EndStoryCommandV1;
export type ContactCommandV1 = { id: string; contact_id: string } & (
  | { type: "unlock_contact" }
  | { type: "reveal_contact_link"; link_id: string }
);

export type SocialCommandV1 = { id: string; app_id: string } & (
  | { type: "unlock_social_profile"; profile_id: string }
  | { type: "publish_social_post"; post_id: string }
);

export function isSocialCommand(command: Readonly<StoryCommandV1> | undefined): command is Readonly<SocialCommandV1> {
  return command?.type === "unlock_social_profile" || command?.type === "publish_social_post";
}

export type WaitForActionCommandV1 = {
  id: string;
  type: "wait_for_action";
  chat_id: string;
  action: { app_id: string } & (
    | { type: "subscribe_social_profile"; profile_id: string }
    | { type: "view_social_post"; post_id: string }
  );
};

export type MessageEventCommandV1 = {
  id: string;
  chat_id: string;
  target_message_id: string;
  sender_id: string;
  delay_ms?: number;
  advance_minutes?: number;
} & (
  | { type: "delete_message"; reveal_to_player?: boolean }
  | { type: "set_message_reaction"; emoji: string }
);

export function isMessageEvent(
  command: Readonly<StoryCommandV1> | { readonly type: "poll" } | undefined,
): command is Readonly<MessageEventCommandV1> {
  return command?.type === "delete_message" || command?.type === "set_message_reaction";
}

export type StoryCommandV1 =
  | MessageEventCommandV1
  | MessageCommandV1 | ChoiceCommandV1 | PollCommandV1 | AdvanceTimeCommandV1 | UnlockChatCommandV1 | UpdateVariablesCommandV1
  | StoryTransferCommandV1 | ContactCommandV1 | SocialCommandV1 | WaitForActionCommandV1;

export function isStoryTransfer(command: Readonly<StoryCommandV1> | undefined): command is Readonly<StoryTransferCommandV1> {
  return command?.type === "branch" || command?.type === "goto_episode" || command?.type === "end_story";
}

export type EpisodeV1 = { id: string; commands: StoryCommandV1[] };

export type GamePackageV1 = {
  manifest: GameManifestV1;
  readonly translations?: Readonly<Partial<Record<Language, TranslationDictionary>>>;
  characters: CharacterV1[];
  chats: ChatV1[];
  variables: VariableV1[];
  readonly contacts?: readonly ContactV1[];
  readonly social?: SocialRegistryV1;
  media?: (MediaV1 & { collectible: boolean; nsfw: boolean })[];
  chapters: { id: string; episodes: EpisodeV1[] }[];
};

export interface GamePackageSource {
  /** Reads a literal, root-relative package path. Rejects if the file cannot be read. */
  readText(path: string): Promise<string>;
}

export type GamePackageErrorCode =
  | "FILE_UNREADABLE"
  | "INVALID_JSON"
  | "UNSUPPORTED_VERSION"
  | "INVALID_STRUCTURE"
  | "INVALID_PATH"
  | "INVALID_TRANSLATION"
  | "UNKNOWN_TRANSLATION_KEY"
  | "TRANSLATION_PLACEHOLDER_MISMATCH"
  | "DUPLICATE_ID"
  | "DUPLICATE_CHAT_MEMBER"
  | "EPISODE_ID_MISMATCH"
  | "UNKNOWN_CHARACTER"
  | "UNKNOWN_CHAT"
  | "UNKNOWN_CHAPTER"
  | "INVALID_START_POINT"
  | "UNKNOWN_EPISODE"
  | "INVALID_EPISODE_TARGET"
  | "MISPLACED_STORY_TRANSFER"
  | "UNKNOWN_VARIABLE"
  | "INVALID_VARIABLE_EFFECT"
  | "INVALID_VARIABLE_CONDITION"
  | "UNKNOWN_CONTACT"
  | "UNKNOWN_CONTACT_LINK"
  | "CONTACT_CHARACTER_MISMATCH"
  | "CONTACT_AVATAR_IS_STORY_MEDIA"
  | "CHARACTER_AVATAR_IS_STORY_MEDIA"
  | "UNKNOWN_SOCIAL_APP"
  | "UNKNOWN_SOCIAL_PROFILE"
  | "UNKNOWN_SOCIAL_POST"
  | "SOCIAL_APP_MISMATCH"
  | "COMMENT_STORY_REQUIRED"
  | "COMMENT_STORY_NO_ENTRY"
  | "UNKNOWN_COMMENT_OPTION"
  | "UNKNOWN_COMMENT_STORY_NODE"
  | "INVALID_COMMENT_STORY_TARGET"
  | "UNREACHABLE_COMMENT_STORY_NODE"
  | "SOCIAL_AVATAR_IS_STORY_MEDIA"
  | "UNKNOWN_MEDIA"
  | "INVALID_MEDIA_EXTENSION"
  | "MEDIA_UNREADABLE"
  | "INVALID_MEDIA_CONTENT"
  | "MEDIA_DECODE_FAILED"
  | "UNKNOWN_MESSAGE"
  | "INVALID_MESSAGE_TARGET"
  | "INVALID_MESSAGE_SENDER"
  | "INVALID_REACTION"
  | "INVALID_POLL_CHAT"
  | "INVALID_POLL_VOTER"
  | "UNKNOWN_POLL_OPTION"
  | "INVALID_TIE_BREAK_ORDER"
  | "SENDER_NOT_CHAT_MEMBER";

export class GamePackageError extends Error {
  readonly code: GamePackageErrorCode;
  readonly file: string;
  readonly fieldPath?: string;

  constructor(code: GamePackageErrorCode, file: string, message: string, fieldPath?: string) {
    super(`${file}${fieldPath ? `#${fieldPath}` : ""}: ${message}`);
    this.name = "GamePackageError";
    this.code = code;
    this.file = file;
    this.fieldPath = fieldPath;
  }
}

async function readJson(source: GamePackageSource, file: string): Promise<unknown> {
  let text: string;
  try {
    text = await source.readText(file);
  } catch {
    throw new GamePackageError("FILE_UNREADABLE", file, "Не удалось прочитать файл пакета.");
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new GamePackageError("INVALID_JSON", file, "Некорректный JSON.");
  }
}

function fieldPointer(error: ErrorObject): string {
  let property: string;
  switch (error.keyword) {
    case "required":
      property = error.params.missingProperty;
      break;
    case "additionalProperties":
      property = error.params.additionalProperty;
      break;
    default:
      return error.instancePath;
  }
  return `${error.instancePath}/${property.replace(/~/g, "~0").replace(/\//g, "~1")}`;
}

function invalidPath(file: string, fieldPath: string): GamePackageError {
  return new GamePackageError("INVALID_PATH", file, "Недопустимый путь к файлу пакета.", fieldPath);
}

function checkStructure<T>(data: unknown, file: string, validate: ValidateFunction<T>): T {
  if (validate(data)) return data;

  const error = validate.errors?.[0];
  if (error && (error.schemaPath === "#/$defs/package_path/pattern" ||
      error.schemaPath === "#/$defs/local_registry_path/pattern" ||
      (validate === validateMedia && error.schemaPath === "#/items/properties/path/pattern") ||
      ((validate === validateCharacters || validate === validateContacts) && error.schemaPath === "#/items/properties/avatar_path/pattern") ||
      (validate === validateSocial && error.schemaPath === "#/properties/avatar_path/pattern"))) {
    throw invalidPath(file, error.instancePath);
  }

  const message = error?.message ? `Некорректная структура JSON (${error.message}).` : "Некорректная структура JSON.";
  throw new GamePackageError("INVALID_STRUCTURE", file, message, error && fieldPointer(error));
}

function checkPathSegments(path: string, fieldPath: string, file = MANIFEST_FILE): void {
  // The schema has already checked the relative path syntax.
  if (path.split("/").some((segment) => segment === "." || segment === "..")) {
    throw invalidPath(file, fieldPath);
  }
}

export async function loadGamePackage(source: GamePackageSource): Promise<GamePackageV1> {
  const data = await readJson(source, MANIFEST_FILE);
  if (data !== null && typeof data === "object" && "format_version" in data) {
    const version = data.format_version;
    if (typeof version === "number" && Number.isInteger(version) && version !== FORMAT_VERSION) {
      throw new GamePackageError("UNSUPPORTED_VERSION", MANIFEST_FILE, "Версия формата не поддерживается.", "/format_version");
    }
  }

  const manifest = checkStructure(data, MANIFEST_FILE, validateManifest);
  if (manifest.start_date !== undefined && !isStoryStartDate(manifest.start_date)) {
    throw new GamePackageError("INVALID_STRUCTURE", MANIFEST_FILE, "Ожидалась существующая календарная дата.", "/start_date");
  }
  const { characters: charactersFile, chats: chatsFile, media: mediaFile, variables: variablesFile, social: socialFile } = manifest.files;
  checkPathSegments(charactersFile, "/files/characters");
  checkPathSegments(chatsFile, "/files/chats");
  if (mediaFile !== undefined) checkPathSegments(mediaFile, "/files/media");
  if (variablesFile !== undefined) checkPathSegments(variablesFile, "/files/variables");
  const contactsFile = manifest.files.contacts;
  if (contactsFile !== undefined) checkPathSegments(contactsFile, "/files/contacts");
  if (socialFile !== undefined) checkPathSegments(socialFile, "/files/social");
  manifest.chapters.forEach((chapter, chapterIndex) => {
    chapter.episodes.forEach(({ file }, episodeIndex) => {
      checkPathSegments(file, `/chapters/${chapterIndex}/episodes/${episodeIndex}/file`);
    });
  });

  const characters = checkStructure(await readJson(source, charactersFile), charactersFile, validateCharacters);
  characters.forEach(({ avatar_path }, index) => {
    if (avatar_path !== undefined) checkPathSegments(avatar_path, `/${index}/avatar_path`, charactersFile);
  });
  const chats = checkStructure(await readJson(source, chatsFile), chatsFile, validateChats);
  const media = mediaFile === undefined ? undefined
    : checkStructure(await readJson(source, mediaFile), mediaFile, validateMedia).map((entry, index) => {
      checkPathSegments(entry.path, `/${index}/path`, mediaFile);
      return { ...entry, collectible: entry.collectible ?? true, nsfw: entry.nsfw ?? false };
    });
  const variables = variablesFile === undefined ? []
    : checkStructure(await readJson(source, variablesFile), variablesFile, validateVariables);
  const contacts = contactsFile === undefined ? undefined
    : checkStructure(await readJson(source, contactsFile), contactsFile, validateContacts);
  contacts?.forEach(({ avatar_path }, index) => {
    if (avatar_path !== undefined) checkPathSegments(avatar_path, `/${index}/avatar_path`, contactsFile);
  });
  const social = socialFile === undefined ? undefined
    : checkStructure(await readJson(source, socialFile), socialFile, validateSocial);
  social?.profiles.forEach(({ avatar_path }, index) => {
    if (avatar_path !== undefined) checkPathSegments(avatar_path, `/profiles/${index}/avatar_path`, socialFile);
  });
  const translations: Partial<Record<Language, TranslationDictionary>> = {};
  const languages = new Set<string>();
  const checkLanguage = (language: string, field: string) => {
    try {
      const canonical = Intl.getCanonicalLocales(language)[0];
      if (!canonical || languages.has(canonical)) throw new Error();
      languages.add(canonical);
    } catch { throw new GamePackageError("INVALID_TRANSLATION", MANIFEST_FILE, "Повтор или недопустимый код языка.", field); }
  };
  checkLanguage(manifest.base_language ?? "ru", "/base_language");
  for (const [index, entry] of (manifest.translations ?? []).entries()) {
    checkPathSegments(entry.file, `/translations/${index}/file`);
    checkLanguage(entry.language, `/translations/${index}/language`);
    const dictionary = await readJson(source, entry.file);
    if (!dictionary || typeof dictionary !== "object" || Array.isArray(dictionary) ||
        Object.values(dictionary).some(value => typeof value !== "string")) {
      throw new GamePackageError("INVALID_TRANSLATION", entry.file, "Словарь должен быть объектом строковых значений.");
    }
    translations[entry.language] = Object.freeze(dictionary as Record<string, string>);
  }
  const chapters: GamePackageV1["chapters"] = [];
  for (const chapter of manifest.chapters) {
    const episodes: EpisodeV1[] = [];
    for (const { file } of chapter.episodes) {
      episodes.push(checkStructure(await readJson(source, file), file, validateEpisode));
    }
    chapters.push({ id: chapter.id, episodes });
  }

  return {
    manifest, characters, chats, variables, chapters,
    ...(manifest.translations === undefined ? {} : { translations }),
    ...(media === undefined ? {} : { media }),
    ...(contacts === undefined ? {} : { contacts }),
    ...(social === undefined ? {} : { social }),
  };
}
