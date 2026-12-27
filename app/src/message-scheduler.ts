import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { getNextStoryCommand, stepStory, type StoryCursorV1, type StoryStateV1 } from "./story-execution.ts";

type SchedulerOptions = {
  readonly now: () => number;
  readonly schedule: (delayMs: number, callback: () => void) => () => void;
  readonly readStory: () => StoryStateV1;
  readonly commitStory: (state: StoryStateV1) => void;
  readonly defaultDelayMs?: number;
};

type Wait = {
  readonly cursor: StoryCursorV1;
  readonly remainingMs: number;
};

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
  let wait: Wait | RunningWait | undefined;

  function replaceWait(next?: Wait) {
    const previous = wait;
    wait = next;
    if (previous && "cancel" in previous) previous.cancel();
  }

  function timeLeft(running: RunningWait): number {
    return Math.max(0, running.remainingMs - (now() - running.startedAt));
  }

  function startWait(cursor: StoryCursorV1, remainingMs: number) {
    const startedAt = now();
    const cancel = schedule(Math.min(remainingMs, MAX_TIMER_DELAY_MS), () => {
      if (wait !== running) return;
      const remainingMs = timeLeft(running);
      if (remainingMs > 0) {
        wait = { cursor, remainingMs };
        refresh();
        return;
      }
      wait = undefined;
      applyStep(cursor, "incoming");
    });
    const running: RunningWait = { cursor, remainingMs, startedAt, cancel };
    wait = running;
  }

  function refresh() {
    const state = readStory();
    const command = getNextStoryCommand(game, state);
    if (state.status !== "ready" || command?.type !== "message" || command.sender_id === game.manifest.player_character_id) {
      replaceWait();
      return;
    }

    const { cursor } = state;
    if (wait && !sameCursor(wait.cursor, cursor)) replaceWait();
    if (command.chat_id !== activeChatId) {
      if (wait && "startedAt" in wait) replaceWait({ cursor, remainingMs: timeLeft(wait) });
      return;
    }
    if (wait && "startedAt" in wait) return;

    const delayMs = Math.min((command.delay_ms ?? defaultDelayMs) / speed, Number.MAX_VALUE);
    startWait(cursor, wait?.remainingMs ?? delayMs);
  }

  function applyStep(expectedCursor: StoryCursorV1, direction: "incoming" | "outgoing"): boolean {
    const state = readStory();
    if (state.status !== "ready" || !sameCursor(expectedCursor, state.cursor)) return false;
    const command = getNextStoryCommand(game, state);
    if (command?.type !== "message" || command.chat_id !== activeChatId) return false;
    const isOutgoing = command.sender_id === game.manifest.player_character_id;
    if (isOutgoing !== (direction === "outgoing")) return false;

    const result = stepStory(game, state, expectedCursor);
    if (result.status !== "applied") return false;
    replaceWait();
    commitStory(result.state);
    refresh();
    return true;
  }

  return {
    update(chatId: string | null, messageSpeed = 1) {
      if (!Number.isFinite(messageSpeed) || messageSpeed <= 0) {
        throw new RangeError("Скорость сообщений должна быть конечной и положительной.");
      }
      activeChatId = chatId;
      speed = messageSpeed;
      refresh();
    },
    accelerate(expectedCursor: StoryCursorV1) {
      return applyStep(expectedCursor, "incoming");
    },
    send(expectedCursor: StoryCursorV1) {
      return applyStep(expectedCursor, "outgoing");
    },
    reset() {
      activeChatId = null;
      replaceWait();
    },
  };
}
