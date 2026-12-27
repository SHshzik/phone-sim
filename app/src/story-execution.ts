import type { ChatV1, ChoiceOptionV1, EpisodeV1, MessageCommandV1, StoryCommandV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";

export type StoryCursorV1 = { readonly episodeId: string; readonly commandId: string };

type MessageContent = Pick<MessageCommandV1, "message_id" | "chat_id" | "sender_id"> &
  ({ text: string; media_id?: never } | { text?: string; media_id: string });
export type StoryMessageV1 = Readonly<MessageContent & { sentAtMinutes: number }>;
type AvailableChatV1 = Readonly<Omit<ChatV1, "member_ids"> & { member_ids: readonly string[] }>;

export type PendingChoiceV1 = {
  readonly cursor: StoryCursorV1;
  readonly chat_id: string;
  readonly options: readonly Readonly<ChoiceOptionV1>[];
};

type StoryPositionV1 =
  | { readonly status: "ready"; readonly cursor: StoryCursorV1 }
  | {
    readonly status: "episode-completed" | "story-completed";
    readonly cursor: { readonly episodeId: string; readonly commandId: null };
  };

export type StoryStateV1 = StoryPositionV1 & {
  readonly gameId: string;
  readonly storyMinutes: number;
  readonly availableChatIds: readonly string[];
  readonly messages: readonly StoryMessageV1[];
};

type PositionRejection = "WRONG_GAME" | "INVALID_CURSOR";
type ReadyRejection = PositionRejection | "EPISODE_COMPLETED" | "STORY_COMPLETED" | "STALE_CURSOR";
type CommandRejection = ReadyRejection | "TIME_OVERFLOW" | "CHAT_LOCKED" | "UNSUPPORTED_VARIABLE_EFFECTS";
type StepRejection = CommandRejection | "CHOICE_REQUIRED";
type ChoiceRejection = CommandRejection | "NO_PENDING_CHOICE" | "UNKNOWN_OPTION";
type AdvanceRejection = PositionRejection | "EPISODE_NOT_COMPLETED" | "STORY_COMPLETED" | "STALE_EPISODE";

type StoryLocation = { episode: EpisodeV1; commandIndex: number; nextEpisode: EpisodeV1 | undefined };

type StoryResultV1<Reason> =
  | { readonly status: "applied"; readonly state: StoryStateV1 }
  | { readonly status: "rejected"; readonly reason: Reason; readonly state: StoryStateV1 };

export type StoryStepResultV1 = StoryResultV1<StepRejection>;
export type StoryChoiceResultV1 = StoryResultV1<ChoiceRejection>;
export type EpisodeAdvanceResultV1 = StoryResultV1<AdvanceRejection>;

const MINUTES_PER_DAY = 24 * 60;

function getStartMinutes(game: ValidatedGamePackageV1): number {
  const [hours, minutes] = (game.manifest.start_time ?? "09:00").split(":").map(Number);
  return hours * 60 + minutes;
}

export function getStoryTime(state: StoryStateV1): { day: number; hhmm: string } {
  return formatStoryMinutes(state.storyMinutes);
}

export function formatStoryMinutes(storyMinutes: number): { day: number; hhmm: string } {
  const minuteOfDay = storyMinutes % MINUTES_PER_DAY;
  const hours = String(Math.floor(minuteOfDay / 60)).padStart(2, "0");
  const minutes = String(minuteOfDay % 60).padStart(2, "0");
  return { day: Math.floor(storyMinutes / MINUTES_PER_DAY) + 1, hhmm: `${hours}:${minutes}` };
}

function getInitialChatIds(game: ValidatedGamePackageV1): readonly string[] {
  return game.manifest.initial_chat_ids ?? game.chats.map(({ id }) => id);
}

function getAdvanceMinutes(command: Exclude<StoryCommandV1, { type: "unlock_chat" | "update_variables" }>): number {
  return command.type === "advance_time" ? command.minutes : command.advance_minutes ?? 0;
}

export function choiceHasVariableEffects(options: readonly Readonly<ChoiceOptionV1>[]): boolean {
  return options.some(({ effects }) => effects !== undefined && effects.length > 0);
}

export function getStartEpisode(game: ValidatedGamePackageV1): EpisodeV1 {
  const startId = game.manifest.start_episode_id;
  for (const chapter of game.chapters) {
    const episode = chapter.episodes.find(({ id }) => id === startId);
    if (episode) return episode;
  }
  throw new Error(`В проверенном пакете отсутствует стартовый эпизод «${startId}».`);
}

function positionAt(episode: EpisodeV1, index: number): StoryPositionV1 {
  const command = episode.commands[index];
  if (command) return { status: "ready", cursor: { episodeId: episode.id, commandId: command.id } };
  return { status: "episode-completed", cursor: { episodeId: episode.id, commandId: null } };
}

function locatePosition(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
): StoryLocation | PositionRejection {
  if (state.gameId !== game.manifest.id) return "WRONG_GAME";

  const episodes = game.chapters.flatMap(({ episodes }) => episodes);
  const startIndex = episodes.findIndex(({ id }) => id === game.manifest.start_episode_id);
  const episodeIndex = episodes.findIndex(({ id }) => id === state.cursor?.episodeId);
  if (startIndex < 0 || episodeIndex < startIndex) return "INVALID_CURSOR";

  const episode = episodes[episodeIndex];
  const nextEpisode = episodes[episodeIndex + 1];
  const commandIndex = state.status === "ready"
    ? episode.commands.findIndex(({ id }) => id === state.cursor.commandId)
    : episode.commands.length;
  if (commandIndex < 0) return "INVALID_CURSOR";
  const expected = positionAt(episode, commandIndex);
  const expectedStatus = state.status === "story-completed" && !nextEpisode ? "story-completed" : expected.status;
  if (state.status !== expectedStatus || state.cursor.commandId !== expected.cursor.commandId) return "INVALID_CURSOR";

  if (!Array.isArray(state.messages) || !Array.isArray(state.availableChatIds)) return "INVALID_CURSOR";
  const availableChatIds = new Set(getInitialChatIds(game));
  let storyMinutes = getStartMinutes(game);
  let messageOffset = 0;
  for (let index = startIndex; index <= episodeIndex; index++) {
    const { commands } = episodes[index];
    const executedCount = index === episodeIndex ? commandIndex : commands.length;
    for (let offset = 0; offset < executedCount; offset++) {
      const command = commands[offset];
      if (command.type === "update_variables" ||
          (command.type === "choice" && choiceHasVariableEffects(command.options))) return "INVALID_CURSOR";
      if (command.type === "unlock_chat") {
        availableChatIds.add(command.chat_id);
        continue;
      }

      storyMinutes += getAdvanceMinutes(command);
      if (!Number.isSafeInteger(storyMinutes)) return "INVALID_CURSOR";
      if (command.type === "advance_time") continue;
      if (!availableChatIds.has(command.chat_id)) return "INVALID_CURSOR";

      const message = state.messages[messageOffset++];
      const senderId = command.type === "message" ? command.sender_id : game.manifest.player_character_id;
      if (!message || message.sentAtMinutes !== storyMinutes ||
          message.chat_id !== command.chat_id || message.sender_id !== senderId) return "INVALID_CURSOR";
      const mediaId = command.type === "message" ? command.media_id : undefined;
      if (message.media_id !== mediaId) return "INVALID_CURSOR";
      const candidates = command.type === "message" ? [command] : command.options;
      if (!candidates.some(({ message_id, text }) => message_id === message.message_id && text === message.text)) {
        return "INVALID_CURSOR";
      }
      // The four fixed fields are the message ID, chat, sender and timestamp.
      const expectedFields = 4 + Number(message.text !== undefined) + Number(mediaId !== undefined);
      if (Object.keys(message).length !== expectedFields) return "INVALID_CURSOR";
    }
  }
  if (state.messages.length !== messageOffset || state.storyMinutes !== storyMinutes) return "INVALID_CURSOR";

  if (state.availableChatIds.length !== availableChatIds.size ||
      [...availableChatIds].some((id, index) => state.availableChatIds[index] !== id)) return "INVALID_CURSOR";

  return { episode, commandIndex, nextEpisode };
}

export function isValidStoryState(game: ValidatedGamePackageV1, state: unknown): state is StoryStateV1 {
  return typeof state === "object" && state !== null &&
    typeof locatePosition(game, state as StoryStateV1) !== "string";
}

function locateReadyPosition(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
  expectedCursor: StoryCursorV1,
): StoryLocation | ReadyRejection {
  const position = locatePosition(game, state);
  if (typeof position === "string") return position;
  if (state.status === "story-completed") return "STORY_COMPLETED";
  if (state.status === "episode-completed") return "EPISODE_COMPLETED";
  if (expectedCursor?.episodeId !== state.cursor.episodeId || expectedCursor.commandId !== state.cursor.commandId) {
    return "STALE_CURSOR";
  }
  return position;
}

function applyCommand(
  state: StoryStateV1,
  position: StoryLocation,
  advanceMinutes: number,
  message?: MessageContent,
): StoryResultV1<"TIME_OVERFLOW"> {
  const storyMinutes = state.storyMinutes + advanceMinutes;
  if (!Number.isSafeInteger(storyMinutes)) return { status: "rejected", reason: "TIME_OVERFLOW", state };

  return {
    status: "applied",
    state: {
      ...state,
      storyMinutes,
      messages: message ? [...state.messages, { ...message, sentAtMinutes: storyMinutes }] : state.messages,
      ...positionAt(position.episode, position.commandIndex + 1),
    },
  };
}

export function createInitialStoryState(game: ValidatedGamePackageV1): StoryStateV1 {
  return {
    gameId: game.manifest.id,
    storyMinutes: getStartMinutes(game),
    availableChatIds: [...getInitialChatIds(game)],
    messages: [],
    ...positionAt(getStartEpisode(game), 0),
  };
}

export function getAvailableChats(game: ValidatedGamePackageV1, state: StoryStateV1): readonly AvailableChatV1[] {
  if (typeof locatePosition(game, state) === "string") return [];

  const chatsById = new Map(game.chats.map((chat) => [chat.id, chat]));
  return state.availableChatIds.map((id) => chatsById.get(id)!);
}

export function getNextStoryCommand(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
): Readonly<StoryCommandV1> | undefined {
  if (state.status !== "ready") return undefined;
  const position = locatePosition(game, state);
  if (typeof position !== "string") return position.episode.commands[position.commandIndex];
}

export function getPendingChoice(game: ValidatedGamePackageV1, state: StoryStateV1): PendingChoiceV1 | undefined {
  if (state.status !== "ready") return undefined;
  const command = getNextStoryCommand(game, state);
  if (command?.type === "choice" && state.availableChatIds.includes(command.chat_id)) {
    return { cursor: state.cursor, chat_id: command.chat_id, options: command.options };
  }
}

export function stepStory(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
  expectedCursor: StoryCursorV1,
): StoryStepResultV1 {
  const position = locateReadyPosition(game, state, expectedCursor);
  if (typeof position === "string") return { status: "rejected", reason: position, state };

  const { episode, commandIndex } = position;
  const command = episode.commands[commandIndex];
  switch (command.type) {
    case "update_variables":
      return { status: "rejected", reason: "UNSUPPORTED_VARIABLE_EFFECTS", state };
    case "advance_time":
      return applyCommand(state, position, getAdvanceMinutes(command));
    case "unlock_chat": {
      const availableChatIds = state.availableChatIds.includes(command.chat_id)
        ? state.availableChatIds
        : [...state.availableChatIds, command.chat_id];
      return {
        status: "applied",
        state: { ...state, availableChatIds, ...positionAt(episode, commandIndex + 1) },
      };
    }
    case "choice":
      if (!state.availableChatIds.includes(command.chat_id)) return { status: "rejected", reason: "CHAT_LOCKED", state };
      if (choiceHasVariableEffects(command.options)) return { status: "rejected", reason: "UNSUPPORTED_VARIABLE_EFFECTS", state };
      return { status: "rejected", reason: "CHOICE_REQUIRED", state };
    case "message": {
      if (!state.availableChatIds.includes(command.chat_id)) return { status: "rejected", reason: "CHAT_LOCKED", state };
      const { message_id, chat_id, sender_id, text, media_id } = command;
      const origin = { message_id, chat_id, sender_id };
      const content = media_id === undefined ? { ...origin, text } :
        { ...origin, media_id, ...(text === undefined ? {} : { text }) };
      return applyCommand(state, position, getAdvanceMinutes(command), content);
    }
  }
}

export function selectChoice(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
  expectedCursor: StoryCursorV1,
  optionId: string,
): StoryChoiceResultV1 {
  const position = locateReadyPosition(game, state, expectedCursor);
  if (typeof position === "string") return { status: "rejected", reason: position, state };

  const command = position.episode.commands[position.commandIndex];
  if (command.type !== "choice") return { status: "rejected", reason: "NO_PENDING_CHOICE", state };
  if (!state.availableChatIds.includes(command.chat_id)) return { status: "rejected", reason: "CHAT_LOCKED", state };
  if (choiceHasVariableEffects(command.options)) return { status: "rejected", reason: "UNSUPPORTED_VARIABLE_EFFECTS", state };
  const option = command.options.find(({ id }) => id === optionId);
  if (!option) return { status: "rejected", reason: "UNKNOWN_OPTION", state };

  return applyCommand(state, position, getAdvanceMinutes(command), {
    message_id: option.message_id,
    chat_id: command.chat_id,
    sender_id: game.manifest.player_character_id,
    text: option.text,
  });
}

export function advanceEpisode(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
  expectedEpisodeId: string,
): EpisodeAdvanceResultV1 {
  const position = locatePosition(game, state);
  if (typeof position === "string") return { status: "rejected", reason: position, state };
  if (state.status === "story-completed") return { status: "rejected", reason: "STORY_COMPLETED", state };
  if (expectedEpisodeId !== state.cursor.episodeId) return { status: "rejected", reason: "STALE_EPISODE", state };
  if (state.status !== "episode-completed") return { status: "rejected", reason: "EPISODE_NOT_COMPLETED", state };

  const { nextEpisode } = position;
  return {
    status: "applied",
    state: nextEpisode ? { ...state, ...positionAt(nextEpisode, 0) } : { ...state, status: "story-completed" },
  };
}
