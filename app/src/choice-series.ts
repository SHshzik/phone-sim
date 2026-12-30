import type { ChoiceCommandV1, ChoiceOptionV1, StoryCommandV1 } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { MINIMUM_CHAT_PAUSE } from "./story-duration.ts";
import { formatStoryMinutes, type StoryStateV1 } from "./story-execution.ts";

type SingleChoice = Readonly<Omit<ChoiceCommandV1, "options">> & {
  readonly options: readonly [Readonly<ChoiceOptionV1>];
};

export type ChoiceSeriesV1 = {
  readonly episodeId: string;
  readonly chatId: string;
  readonly commands: readonly SingleChoice[];
};

function isSeriesChoice(command: StoryCommandV1): command is SingleChoice & ChoiceCommandV1 {
  return command.type === "choice" && command.options.length === 1 &&
    command.options[0].consequence_hint === undefined;
}

/** Finds maximal structural candidates. Midnight is checked on the actual route. */
export function findChoiceSeries(game: ValidatedGamePackageV1): readonly ChoiceSeriesV1[] {
  const series: ChoiceSeriesV1[] = [];
  for (const chapter of game.chapters) {
    for (const episode of chapter.episodes) {
      let commands: SingleChoice[] = [];
      for (const command of episode.commands) {
        const eligible = isSeriesChoice(command);
        const previous = commands[commands.length - 1];
        if (previous && (!eligible || command.chat_id !== previous.chat_id ||
            (command.advance_minutes ?? 0) >= MINIMUM_CHAT_PAUSE)) {
          if (commands.length > 1) series.push({ episodeId: episode.id, chatId: previous.chat_id, commands });
          commands = [];
        }
        if (eligible) commands.push(command);
      }
      if (commands.length > 1) {
        series.push({ episodeId: episode.id, chatId: commands[0].chat_id, commands });
      }
    }
  }
  return series;
}

/** Inspects an already verified playthrough. The caller controls playback and the active chat. */
export function getChoiceSeriesContinuation(series: ChoiceSeriesV1, state: StoryStateV1): SingleChoice | undefined {
  if (state.status !== "ready" || state.cursor.episodeId !== series.episodeId) return;
  const index = series.commands.findIndex(({ id }) => id === state.cursor.commandId);
  if (index < 1) return;

  const previous = state.messages[state.messages.length - 1];
  const command = series.commands[index];
  if (!previous || previous.message_id !== series.commands[index - 1].options[0].message_id ||
      previous.chat_id !== series.chatId || previous.sentAtMinutes !== state.storyMinutes) return;

  const nextMinutes = previous.sentAtMinutes + (command.advance_minutes ?? 0);
  if (Number.isSafeInteger(nextMinutes) &&
      formatStoryMinutes(previous.sentAtMinutes).day === formatStoryMinutes(nextMinutes).day) return command;
}
