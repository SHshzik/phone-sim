import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import {
  getNextStoryCommand, getPendingChoice, selectChoice, stepStory, type StoryCursorV1, type StoryStateV1,
} from "./story-execution.ts";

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
} & (
  | { readonly kind: "incoming" }
  | { readonly kind: "choice"; readonly optionId: string }
  | { readonly kind: "advance-time" }
);

type RunningWait = Wait & {
  readonly startedAt: number;
  readonly cancel: () => void;
};

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function sameCursor(left: StoryCursorV1, right: StoryCursorV1): boolean {
  return left.episodeId === right.episodeId && left.commandId === right.commandId;
}

export function getLinearChatContext(game: ValidatedGamePackageV1) {
  const chatIds = new Set<string>();
  for (const { episodes } of game.chapters) {
    for (const { commands } of episodes) {
      for (const command of commands) {
        if (command.type === "message" || command.type === "choice") chatIds.add(command.chat_id);
      }
    }
  }
  return {
    chat: game.chats.find(({ id }) => chatIds.has(id)) ?? game.chats[0],
    supported: chatIds.size <= 1,
  };
}

export function createMessageScheduler(game: ValidatedGamePackageV1, options: SchedulerOptions) {
  const { now, schedule, readStory, commitStory, defaultDelayMs = 1000 } = options;
  if (!Number.isFinite(defaultDelayMs) || defaultDelayMs < 0) {
    throw new RangeError("Задержка по умолчанию должна быть конечной и неотрицательной.");
  }

  const linearContext = getLinearChatContext(game);
  // The phone uses an empty ID for its open conversation when there are no chat definitions.
  const timeChatId = linearContext.supported ? linearContext.chat?.id ?? "" : undefined;
  let activeChatId: string | null = null;
  let speed = 1;
  let autoReplies = false;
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
        case "advance-time":
          applyStep(pending.cursor, "advance-time");
          break;
      }
    });
    const running: RunningWait = { ...pending, startedAt, cancel };
    wait = running;
  }

  function refresh() {
    const state = readStory();
    const command = getNextStoryCommand(game, state);
    if (state.status === "ready" && command?.type === "advance_time" && activeChatId === timeChatId) {
      if (wait?.kind === "advance-time" && sameCursor(wait.cursor, state.cursor)) return;
      replaceWait();
      startWait({ kind: "advance-time", cursor: state.cursor, remainingMs: 0 });
      return;
    }

    if ((command?.type === "message" || command?.type === "choice") &&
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

    if (state.status !== "ready" || command?.type !== "message" || command.sender_id === game.manifest.player_character_id) {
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

  function applyStep(expectedCursor: StoryCursorV1, kind: "incoming" | "outgoing" | "advance-time"): boolean {
    const state = readStory();
    if (state.status !== "ready" || !sameCursor(expectedCursor, state.cursor)) return false;
    const command = getNextStoryCommand(game, state);
    if (kind === "advance-time") {
      if (activeChatId !== timeChatId || command?.type !== "advance_time") return false;
    } else {
      if (command?.type !== "message" || command.chat_id !== activeChatId) return false;
      const isOutgoing = command.sender_id === game.manifest.player_character_id;
      if (isOutgoing !== (kind === "outgoing")) return false;
    }

    const result = stepStory(game, state, expectedCursor);
    if (result.status !== "applied") return false;
    return commit(result.state);
  }

  function applyChoice(expectedCursor: StoryCursorV1, optionId: string, automatic: boolean): boolean {
    const state = readStory();
    const choice = getPendingChoice(game, state);
    if (!choice || choice.chat_id !== activeChatId || !sameCursor(choice.cursor, expectedCursor)) return false;
    if (automatic && (!autoReplies || choice.options.length !== 1)) return false;

    const result = selectChoice(game, state, expectedCursor, optionId);
    if (result.status !== "applied") return false;
    return commit(result.state);
  }

  return {
    update(chatId: string | null, messageSpeed = 1, settings?: { readonly autoReplies: boolean }) {
      if (!Number.isFinite(messageSpeed) || messageSpeed <= 0) {
        throw new RangeError("Скорость сообщений должна быть конечной и положительной.");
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
    reset() {
      activeChatId = null;
      replaceWait();
    },
  };
}
