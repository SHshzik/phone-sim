import { isMessageEvent } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import {
  getNextStoryCommand, getPendingChoice, getPendingPoll, hasUnsupportedLocalCondition, selectChoice, selectPollOption, stepStory,
  type StoryCursorV1, type StoryStateV1,
} from "./story-execution.ts";

type SchedulerOptions = {
  readonly now: () => number;
  readonly schedule: (delayMs: number, callback: () => void) => () => void;
  readonly readStory: () => StoryStateV1;
  readonly commitStory: (state: StoryStateV1) => void;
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
};

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function sameCursor(left: StoryCursorV1, right: StoryCursorV1): boolean {
  return left.episodeId === right.episodeId && left.commandId === right.commandId;
}

export function createMessageScheduler(game: ValidatedGamePackageV1, options: SchedulerOptions) {
  const { now, schedule, readStory, commitStory, defaultDelayMs = 1000 } = options;
  if (!Number.isFinite(defaultDelayMs) || defaultDelayMs < 0) {
    throw new RangeError("Задержка по умолчанию должна быть конечной и неотрицательной.");
  }

  let activeChatId: string | null = null;
  let speed = 1;
  let autoReplies = false;
  let failedCursor: StoryCursorV1 | undefined;
  let wait: Wait | RunningWait | undefined;

  function replaceWait(next?: Wait) {
    const previous = wait;
    wait = next;
    if (previous && "cancel" in previous) previous.cancel();
  }

  function timeLeft(running: RunningWait): number {
    return Math.max(0, running.remainingMs - (now() - running.startedAt));
  }

  function startWait(pending: Wait) {
    const startedAt = now();
    const cancel = schedule(Math.min(pending.remainingMs, MAX_TIMER_DELAY_MS), () => {
      if (wait !== running) return;
      const remainingMs = timeLeft(running);
      if (remainingMs > 0) {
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
    const running: RunningWait = { ...pending, startedAt, cancel };
    wait = running;
  }

  function refresh() {
    const state = readStory();
    const command = getNextStoryCommand(game, state);
    if (failedCursor && (state.status !== "ready" || !sameCursor(failedCursor, state.cursor))) failedCursor = undefined;
    if (command?.type === "poll" || failedCursor) {
      replaceWait();
      return;
    }
    if (state.status === "ready" && hasUnsupportedLocalCondition(command)) {
      replaceWait();
      failedCursor = state.cursor;
      options.reportRejection?.("UNSUPPORTED_LOCAL_STORY_CONDITION");
      return;
    }
    if ((command?.type === "message" || command?.type === "choice" || isMessageEvent(command)) &&
        !state.availableChatIds.includes(command.chat_id)) {
      replaceWait();
      return;
    }
    if (state.status === "ready" && command?.type === "choice" && command.chat_id === activeChatId &&
        autoReplies && command.options.length === 1) {
      const optionId = command.options[0].id;
      if (wait?.kind === "choice" && wait.optionId === optionId && sameCursor(wait.cursor, state.cursor)) return;
      replaceWait();
      startWait({ kind: "choice", cursor: state.cursor, optionId, remainingMs: 0 });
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
    startWait({ kind: "incoming", cursor, remainingMs: wait?.remainingMs ?? delayMs });
  }

  function commit(state: StoryStateV1): true {
    replaceWait();
    commitStory(state);
    refresh();
    return true;
  }

  function applyStep(expectedCursor: StoryCursorV1, direction: "incoming" | "outgoing"): boolean {
    const state = readStory();
    if (state.status !== "ready" || !sameCursor(expectedCursor, state.cursor)) return false;
    const command = getNextStoryCommand(game, state);
    if ((!isMessageEvent(command) && command?.type !== "message") || command.chat_id !== activeChatId ||
        (failedCursor && sameCursor(failedCursor, state.cursor))) return false;
    const isOutgoing = command.type === "message" && command.sender_id === game.manifest.player_character_id;
    if (isOutgoing !== (direction === "outgoing")) return false;

    const result = stepStory(game, state, expectedCursor);
    if (result.status !== "applied") {
      if (isMessageEvent(command)) {
        failedCursor = state.cursor;
        replaceWait();
      }
      if (result.status === "rejected") options.reportRejection?.(result.reason);
      return false;
    }
    return commit(result.state);
  }

  function applyChoice(expectedCursor: StoryCursorV1, optionId: string, automatic: boolean): boolean {
    const state = readStory();
    const choice = getPendingChoice(game, state);
    if (!choice || choice.chat_id !== activeChatId || !sameCursor(choice.cursor, expectedCursor)) return false;
    if (automatic && (!autoReplies || choice.options.length !== 1)) return false;

    const result = selectChoice(game, state, expectedCursor, optionId);
    if (result.status !== "applied") {
      options.reportRejection?.(result.reason);
      return false;
    }
    return commit(result.state);
  }

  return {
    update(chatId: string | null, messageSpeed = 1, settings?: { readonly autoReplies: boolean }) {
      if (!Number.isFinite(messageSpeed) || messageSpeed <= 0) {
        throw new RangeError("Скорость сообщений должна быть конечной и положительной.");
      }
      // Invalidate the old callback, preserving the already scaled interval.
      if (wait?.kind === "incoming" && "startedAt" in wait &&
          (speed !== messageSpeed || (settings && settings.autoReplies !== autoReplies))) {
        replaceWait({ kind: "incoming", cursor: wait.cursor, remainingMs: timeLeft(wait) });
      }
      activeChatId = chatId;
      speed = messageSpeed;
      autoReplies = settings?.autoReplies ?? autoReplies;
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
      const result = selectPollOption(game, state, expectedCursor, chatId, messageId, optionId);
      if (result.status === "rejected") {
        options.reportRejection?.(result.reason);
        return false;
      }
      return commit(result.state);
    },
    reset() {
      failedCursor = undefined;
      activeChatId = null;
      replaceWait();
    },
  };
}
