import { findChoiceSeries, getChoiceSeriesContinuation, type ChoiceSeriesV1 } from "./choice-series.ts";
import { isMessageEvent } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import {
  getMessageConditionResult, getNextStoryCommand, getPendingChoice, getPendingPoll, selectChoice, selectPollOption, stepStory,
  type StoryCursorV1, type StoryStateV1,
} from "./story-execution.ts";

type SchedulerOptions = {
  readonly now: () => number;
  readonly schedule: (delayMs: number, callback: () => void) => () => void;
  readonly readStory: () => StoryStateV1;
  readonly isMessageRead?: (messageId: string) => boolean;
  readonly commitStory: (state: StoryStateV1) => boolean | void;
  // Capture an accepted-publication callback immediately before a synchronous engine call.
  readonly captureCommit?: () => (state: StoryStateV1) => boolean | void;
  readonly reportRejection?: (reason: string) => void;
  readonly defaultDelayMs?: number;
};

type Wait = {
  readonly cursor: StoryCursorV1;
  readonly remainingMs: number;
} & (
  | { readonly kind: "incoming" }
  | { readonly kind: "choice"; readonly optionId: string }
);

type RunningWait = Wait & {
  readonly startedAt: number;
  readonly cancel: () => void;
  readonly accelerated?: boolean;
};

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const READ_REPLAY_DELAY_MS = 100;
const choiceSeriesByGame = new WeakMap<ValidatedGamePackageV1, Map<string, Map<string, ChoiceSeriesV1>>>();

function indexChoiceSeries(game: ValidatedGamePackageV1) {
  const cached = choiceSeriesByGame.get(game);
  if (cached) return cached;

  const index = new Map<string, Map<string, ChoiceSeriesV1>>();
  for (const series of findChoiceSeries(game)) {
    let episode = index.get(series.episodeId);
    if (!episode) {
      episode = new Map();
      index.set(series.episodeId, episode);
    }
    for (const command of series.commands.slice(1)) episode.set(command.id, series);
  }
  choiceSeriesByGame.set(game, index);
  return index;
}

function sameCursor(left: StoryCursorV1, right: StoryCursorV1): boolean {
  return left.episodeId === right.episodeId && left.commandId === right.commandId;
}

export function createMessageScheduler(game: ValidatedGamePackageV1, options: SchedulerOptions) {
  const { now, schedule, readStory, commitStory, defaultDelayMs = 1000 } = options;
  const choiceSeries = indexChoiceSeries(game);
  if (!Number.isFinite(defaultDelayMs) || defaultDelayMs < 0) {
    throw new RangeError("Задержка по умолчанию должна быть конечной и неотрицательной.");
  }

  let activeChatId: string | null = null;
  let speed = 1;
  let autoReplies = false;
  let accelerateRead = false;
  let failedCursor: StoryCursorV1 | undefined;
  let wait: Wait | RunningWait | undefined;

  function isChoiceSeriesContinuation(state: StoryStateV1): boolean {
    if (state.status !== "ready") return false;
    const series = choiceSeries.get(state.cursor.episodeId)?.get(state.cursor.commandId);
    return series !== undefined && series.chatId === activeChatId &&
      state.availableChatIds.includes(series.chatId) && getChoiceSeriesContinuation(series, state) !== undefined;
  }

  function isAcceleratedChoice(choice: ReturnType<typeof getPendingChoice>): boolean {
    return !!(accelerateRead && choice && choice.chat_id === activeChatId && choice.options.length === 1 &&
      !(failedCursor && sameCursor(failedCursor, choice.cursor)) &&
      options.isMessageRead?.(choice.options[0].message_id));
  }

  function replaceWait(next?: Wait) {
    const previous = wait;
    wait = next;
    if (previous && "cancel" in previous) previous.cancel();
  }

  function timeLeft(running: RunningWait): number {
    if (running.accelerated) return running.remainingMs;
    return Math.max(0, running.remainingMs - (now() - running.startedAt));
  }

  function startWait(pending: Wait, accelerated = false) {
    const startedAt = now();
    const cancel = schedule(accelerated ? READ_REPLAY_DELAY_MS : Math.min(pending.remainingMs, MAX_TIMER_DELAY_MS), () => {
      if (wait !== running) return;
      const remainingMs = timeLeft(running);
      if (!accelerated && remainingMs > 0) {
        wait = { ...pending, remainingMs };
        refresh();
        return;
      }
      wait = undefined;
      switch (pending.kind) {
        case "incoming":
          applyStep(pending.cursor, "incoming");
          break;
        case "choice":
          applyChoice(pending.cursor, pending.optionId, true);
          break;
      }
    });
    const running: RunningWait = { ...pending, startedAt, cancel, accelerated };
    wait = running;
  }

  function refresh() {
    const state = readStory();
    const command = getNextStoryCommand(game, state);
    if (failedCursor && (state.status !== "ready" || !sameCursor(failedCursor, state.cursor))) failedCursor = undefined;
    if (command?.type === "poll" || (command?.type === "message" && getMessageConditionResult(command, state) !== true) || failedCursor) {
      replaceWait();
      return;
    }
    if ((command?.type === "message" || command?.type === "choice" || isMessageEvent(command)) &&
        !state.availableChatIds.includes(command.chat_id)) {
      replaceWait();
      return;
    }
    if (state.status === "ready" && command?.type === "choice" && command.chat_id === activeChatId &&
        command.options.length === 1 &&
        (autoReplies || isChoiceSeriesContinuation(state) || isAcceleratedChoice(getPendingChoice(game, state)))) {
      const optionId = command.options[0].id;
      if (wait?.kind === "choice" && wait.optionId === optionId && sameCursor(wait.cursor, state.cursor)) return;
      replaceWait();
      startWait({ kind: "choice", cursor: state.cursor, optionId, remainingMs: 0 }, isAcceleratedChoice(getPendingChoice(game, state)));
      return;
    }

    if (state.status !== "ready" || (!isMessageEvent(command) &&
        (command?.type !== "message" || command.sender_id === game.manifest.player_character_id))) {
      replaceWait();
      return;
    }

    const { cursor } = state;
    if (wait && (wait.kind !== "incoming" || !sameCursor(wait.cursor, cursor))) replaceWait();
    if (command.chat_id !== activeChatId) {
      if (wait && "startedAt" in wait) replaceWait({ kind: "incoming", cursor, remainingMs: timeLeft(wait) });
      return;
    }
    if (wait && "startedAt" in wait) return;

    const delayMs = Math.min((command.delay_ms ?? defaultDelayMs) / speed, Number.MAX_VALUE);
    const accelerated = !!(accelerateRead && command.type === "message" && options.isMessageRead?.(command.message_id));
    startWait({ kind: "incoming", cursor, remainingMs: wait?.remainingMs ?? delayMs }, accelerated);
  }

  function commit(state: StoryStateV1, publish: typeof commitStory): boolean {
    replaceWait();
    const accepted = publish(state) !== false;
    refresh();
    return accepted;
  }

  function captureCommit() { return options.captureCommit?.() ?? commitStory; }

  function applyStep(expectedCursor: StoryCursorV1, direction: "incoming" | "outgoing"): boolean {
    const state = readStory();
    if (state.status !== "ready" || !sameCursor(expectedCursor, state.cursor)) return false;
    const command = getNextStoryCommand(game, state);
    if ((!isMessageEvent(command) && command?.type !== "message") || command.chat_id !== activeChatId ||
        (failedCursor && sameCursor(failedCursor, state.cursor))) return false;
    const isOutgoing = command.type === "message" && command.sender_id === game.manifest.player_character_id;
    if (isOutgoing !== (direction === "outgoing")) return false;
    if (command.type === "message" && getMessageConditionResult(command, state) !== true) return false;

    const publish = captureCommit();
    const result = stepStory(game, state, expectedCursor);
    if (result.status !== "applied") {
      if (isMessageEvent(command) || direction === "incoming") {
        failedCursor = state.cursor;
        replaceWait();
      }
      if (result.status === "rejected") options.reportRejection?.(result.reason);
      return false;
    }
    return commit(result.state, publish);
  }

  function applyChoice(expectedCursor: StoryCursorV1, optionId: string, automatic: boolean): boolean {
    const state = readStory();
    const choice = getPendingChoice(game, state);
    if (!choice || choice.chat_id !== activeChatId || !sameCursor(choice.cursor, expectedCursor)) return false;
    if (automatic && (choice.options.length !== 1 || (failedCursor && sameCursor(failedCursor, choice.cursor)) ||
        (!autoReplies && !isChoiceSeriesContinuation(state) && !isAcceleratedChoice(choice)))) return false;

    const publish = captureCommit();
    const result = selectChoice(game, state, expectedCursor, optionId);
    if (result.status !== "applied") {
      if (automatic) failedCursor = choice.cursor;
      options.reportRejection?.(result.reason);
      return false;
    }
    return commit(result.state, publish);
  }

  return {
    isChoiceSeriesContinuation,
    isAcceleratedChoice,
    update(chatId: string | null, messageSpeed = 1,
      settings?: { readonly autoReplies: boolean; readonly accelerateRead?: boolean }) {
      if (!Number.isFinite(messageSpeed) || messageSpeed <= 0) {
        throw new RangeError("Скорость сообщений должна быть конечной и положительной.");
      }
      const nextAccelerateRead = settings?.accelerateRead ?? false;
      const modeChanged = accelerateRead !== nextAccelerateRead;
      // Preserve the ordinary interval if acceleration is cancelled before delivery.
      if (wait?.kind === "incoming" && "startedAt" in wait &&
          (modeChanged || speed !== messageSpeed || (settings && settings.autoReplies !== autoReplies))) {
        replaceWait({ kind: "incoming", cursor: wait.cursor, remainingMs: timeLeft(wait) });
      } else if (modeChanged && wait?.kind === "choice") {
        replaceWait();
      }
      activeChatId = chatId;
      speed = messageSpeed;
      autoReplies = settings?.autoReplies ?? autoReplies;
      accelerateRead = nextAccelerateRead;
      refresh();
    },
    accelerate(expectedCursor: StoryCursorV1) {
      return applyStep(expectedCursor, "incoming");
    },
    send(expectedCursor: StoryCursorV1) {
      return applyStep(expectedCursor, "outgoing");
    },
    selectChoice(expectedCursor: StoryCursorV1, optionId: string) {
      return applyChoice(expectedCursor, optionId, false);
    },
    selectPollOption(expectedCursor: StoryCursorV1, chatId: string, messageId: string, optionId: string): boolean {
      if (activeChatId !== chatId) return false;
      const state = readStory();
      if (state.status !== "ready" || !sameCursor(state.cursor, expectedCursor)) return false;
      const poll = getPendingPoll(game, state);
      if (!poll || poll.chat_id !== chatId ||
          poll.message_id !== messageId || !poll.options.some(option => option.id === optionId)) return false;
      const publish = captureCommit();
      const result = selectPollOption(game, state, expectedCursor, chatId, messageId, optionId);
      if (result.status === "rejected") {
        options.reportRejection?.(result.reason);
        return false;
      }
      return commit(result.state, publish);
    },
    reset() {
      failedCursor = undefined;
      activeChatId = null;
      accelerateRead = false;
      replaceWait();
    },
  };
}
