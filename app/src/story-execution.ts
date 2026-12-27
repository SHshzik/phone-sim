import type { EpisodeV1, MessageCommandV1, StoryCommandV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";

export type StoryCursorV1 = { readonly episodeId: string; readonly commandId: string };

export type StoryMessageV1 = Readonly<Pick<MessageCommandV1, "message_id" | "chat_id" | "sender_id" | "text">>;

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
type StepRejection = PositionRejection | "EPISODE_COMPLETED" | "STORY_COMPLETED" | "STALE_CURSOR" | "CHOICE_REQUIRED";
type AdvanceRejection = PositionRejection | "EPISODE_NOT_COMPLETED" | "STORY_COMPLETED" | "STALE_EPISODE";

type StoryResultV1<Reason> =
  | { readonly status: "applied"; readonly state: StoryStateV1 }
  | { readonly status: "rejected"; readonly reason: Reason; readonly state: StoryStateV1 };

export type StoryStepResultV1 = StoryResultV1<StepRejection>;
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
): { episode: EpisodeV1; commandIndex: number; nextEpisode: EpisodeV1 | undefined } | PositionRejection {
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

  // Each executed command in the current subset contributes one message.
  let expectedCount = commandIndex;
  for (let index = startIndex; index < episodeIndex; index++) {
    expectedCount += episodes[index].commands.length;
  }
  if (state.messages.length !== expectedCount) return "INVALID_CURSOR";

  return { episode, commandIndex, nextEpisode };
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

export function stepStory(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
  expectedCursor: StoryCursorV1,
): StoryStepResultV1 {
  const position = locatePosition(game, state);
  if (typeof position === "string") return { status: "rejected", reason: position, state };
  if (state.status === "story-completed") return { status: "rejected", reason: "STORY_COMPLETED", state };
  if (state.status === "episode-completed") return { status: "rejected", reason: "EPISODE_COMPLETED", state };
  if (expectedCursor?.episodeId !== state.cursor.episodeId || expectedCursor.commandId !== state.cursor.commandId) {
    return { status: "rejected", reason: "STALE_CURSOR", state };
  }

  const { episode, commandIndex } = position;
  const command = episode.commands[commandIndex];
  switch (command.type) {
    case "choice":
      return { status: "rejected", reason: "CHOICE_REQUIRED", state };
    case "message": {
      const { message_id, chat_id, sender_id, text } = command;
      return {
        status: "applied",
        state: {
          gameId: state.gameId,
          messages: [...state.messages, { message_id, chat_id, sender_id, text }],
          ...positionAt(episode, commandIndex + 1),
        },
      };
    }
  }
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
