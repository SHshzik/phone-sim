import type { EpisodeV1, MessageCommandV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";

export type StoryCursorV1 = { readonly episodeId: string; readonly commandId: string };

export type StoryMessageV1 = Readonly<Pick<MessageCommandV1, "message_id" | "chat_id" | "sender_id" | "text">>;

type StoryPositionV1 =
  | { readonly status: "ready"; readonly cursor: StoryCursorV1 }
  | { readonly status: "episode-completed"; readonly cursor: { readonly episodeId: string; readonly commandId: null } };

export type StoryStateV1 = StoryPositionV1 & {
  readonly gameId: string;
  readonly messages: readonly StoryMessageV1[];
};

type StepRejection = "WRONG_GAME" | "INVALID_CURSOR" | "EPISODE_COMPLETED" | "STALE_CURSOR";

export type StoryStepResultV1 =
  | { readonly status: "applied"; readonly state: StoryStateV1 }
  | { readonly status: "rejected"; readonly reason: StepRejection; readonly state: StoryStateV1 };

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

function applyCommand(
  messages: readonly StoryMessageV1[],
  command: MessageCommandV1,
): readonly StoryMessageV1[] {
  switch (command.type) {
    case "message": {
      const { message_id, chat_id, sender_id, text } = command;
      return [...messages, { message_id, chat_id, sender_id, text }];
    }
  }
}

export function createInitialStoryState(game: ValidatedGamePackageV1): StoryStateV1 {
  return { gameId: game.manifest.id, messages: [], ...positionAt(getStartEpisode(game), 0) };
}

export function stepStory(
  game: ValidatedGamePackageV1,
  state: StoryStateV1,
  expectedCursor: StoryCursorV1,
): StoryStepResultV1 {
  if (state.gameId !== game.manifest.id) return { status: "rejected", reason: "WRONG_GAME", state };

  const episode = getStartEpisode(game);
  // In this linear subset, every executed command contributes one message.
  const index = state.messages.length;
  const position = positionAt(episode, index);
  if (index > episode.commands.length || state.status !== position.status ||
      state.cursor?.episodeId !== position.cursor.episodeId || state.cursor.commandId !== position.cursor.commandId) {
    return { status: "rejected", reason: "INVALID_CURSOR", state };
  }
  if (position.status === "episode-completed") return { status: "rejected", reason: "EPISODE_COMPLETED", state };
  if (expectedCursor?.episodeId !== position.cursor.episodeId || expectedCursor.commandId !== position.cursor.commandId) {
    return { status: "rejected", reason: "STALE_CURSOR", state };
  }

  return {
    status: "applied",
    state: {
      gameId: state.gameId,
      messages: applyCommand(state.messages, episode.commands[index]),
      ...positionAt(episode, index + 1),
    },
  };
}
