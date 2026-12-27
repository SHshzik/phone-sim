import type { ChoiceOptionV1, EpisodeV1, MessageCommandV1, StoryCommandV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";

export type StoryCursorV1 = { readonly episodeId: string; readonly commandId: string };

export type StoryMessageV1 = Readonly<Pick<MessageCommandV1, "message_id" | "chat_id" | "sender_id" | "text">>;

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
  readonly messages: readonly StoryMessageV1[];
};

type PositionRejection = "WRONG_GAME" | "INVALID_CURSOR";
type ReadyRejection = PositionRejection | "EPISODE_COMPLETED" | "STORY_COMPLETED" | "STALE_CURSOR";
type StepRejection = ReadyRejection | "CHOICE_REQUIRED" | "UNSUPPORTED_COMMAND";
type ChoiceRejection = ReadyRejection | "NO_PENDING_CHOICE" | "UNKNOWN_OPTION";
type AdvanceRejection = PositionRejection | "EPISODE_NOT_COMPLETED" | "STORY_COMPLETED" | "STALE_EPISODE";

type StoryLocation = { episode: EpisodeV1; commandIndex: number; nextEpisode: EpisodeV1 | undefined };

type StoryResultV1<Reason> =
  | { readonly status: "applied"; readonly state: StoryStateV1 }
  | { readonly status: "rejected"; readonly reason: Reason; readonly state: StoryStateV1 };

export type StoryStepResultV1 = StoryResultV1<StepRejection>;
export type StoryChoiceResultV1 = StoryResultV1<ChoiceRejection>;
export type EpisodeAdvanceResultV1 = StoryResultV1<AdvanceRejection>;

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

  // Every supported command contributes one message, including a resolved choice.
  let messageOffset = 0;
  for (let index = startIndex; index <= episodeIndex; index++) {
    const { commands } = episodes[index];
    const executedCount = index === episodeIndex ? commandIndex : commands.length;
    for (let offset = 0; offset < executedCount; offset++) {
      const command = commands[offset];
      if (command.type === "advance_time") return "INVALID_CURSOR";
      if (command.type !== "choice") continue;
      const message = state.messages[messageOffset + offset];
      if (!message || message.chat_id !== command.chat_id || message.sender_id !== game.manifest.player_character_id ||
          !command.options.some(({ message_id, text }) => message_id === message.message_id && text === message.text)) {
        return "INVALID_CURSOR";
      }
    }
    messageOffset += executedCount;
  }
  if (state.messages.length !== messageOffset) return "INVALID_CURSOR";

  return { episode, commandIndex, nextEpisode };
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

function appendMessage(state: StoryStateV1, position: StoryLocation, message: StoryMessageV1): StoryStateV1 {
  return {
    gameId: state.gameId,
    messages: [...state.messages, message],
    ...positionAt(position.episode, position.commandIndex + 1),
  };
}

export function createInitialStoryState(game: ValidatedGamePackageV1): StoryStateV1 {
  return { gameId: game.manifest.id, messages: [], ...positionAt(getStartEpisode(game), 0) };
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
  if (command?.type === "choice") {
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
    case "advance_time":
      return { status: "rejected", reason: "UNSUPPORTED_COMMAND", state };
    case "choice":
      return { status: "rejected", reason: "CHOICE_REQUIRED", state };
    case "message": {
      const { message_id, chat_id, sender_id, text } = command;
      return {
        status: "applied",
        state: appendMessage(state, position, { message_id, chat_id, sender_id, text }),
      };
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
  const option = command.options.find(({ id }) => id === optionId);
  if (!option) return { status: "rejected", reason: "UNKNOWN_OPTION", state };

  return {
    status: "applied",
    state: appendMessage(state, position, {
      message_id: option.message_id,
      chat_id: command.chat_id,
      sender_id: game.manifest.player_character_id,
      text: option.text,
    }),
  };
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
