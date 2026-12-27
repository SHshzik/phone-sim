import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { createMessageScheduler } from "./message-scheduler.ts";
import {
  advanceEpisode, getAvailableChats, getNextStoryCommand, getPendingChoice, stepStory,
  type StoryMessageV1, type StoryStateV1,
} from "./story-execution.ts";

type PlaybackOptions = Parameters<typeof createMessageScheduler>[1];

export type PhoneContext =
  | { readonly screen: "home" | "messenger" | "settings" | "blocked" }
  | { readonly screen: "chat"; readonly chatId: string };

type ControlStep = { readonly episodeId: string; readonly commandId: string | null };
type PendingControl = ControlStep & { readonly cancel: () => void };
type AvailableChat = ReturnType<typeof getAvailableChats>[number];
type StoryRoute =
  | { readonly status: "idle" }
  | { readonly status: "chat"; readonly chat: AvailableChat; readonly waitingForChat: boolean }
  | { readonly status: "blocked"; readonly reason: "CHAT_LOCKED" | "UNSUPPORTED_ATTACHMENT" };

function lastMessageChat(state: StoryStateV1): string | undefined {
  return state.messages[state.messages.length - 1]?.chat_id;
}

export function createPhonePlayback(game: ValidatedGamePackageV1, options: PlaybackOptions) {
  let context: PhoneContext = { screen: "home" };
  let speed = 1;
  let autoReplies = false;
  let pendingControl: PendingControl | undefined;

  const scheduler = createMessageScheduler(game, {
    ...options,
    commitStory: publish,
  });

  function openChatId(): string | null {
    return context.screen === "chat" ? context.chatId : null;
  }

  function publish(state: StoryStateV1) {
    options.commitStory(state);
    refresh();
  }

  function stopControl() {
    const cancel = pendingControl?.cancel;
    pendingControl = undefined;
    cancel?.();
  }

  function controlStep(state: StoryStateV1): ControlStep | undefined {
    const lastChatId = lastMessageChat(state);
    const canProgress = lastChatId === undefined ? context.screen === "messenger" : openChatId() === lastChatId;
    if (!canProgress) return undefined;
    if (state.status === "episode-completed") return state.cursor;
    const command = getNextStoryCommand(game, state);
    if (command?.type === "advance_time" || command?.type === "unlock_chat") return state.cursor;
  }

  function refresh() {
    const step = controlStep(options.readStory());
    if (!step || pendingControl?.episodeId !== step.episodeId || pendingControl.commandId !== step.commandId) {
      stopControl();
    }
    scheduler.update(openChatId(), speed, { autoReplies });
    if (step && !pendingControl) queueControl(step);
  }

  function queueControl(step: ControlStep) {
    const { episodeId, commandId } = step;
    const cancel = options.schedule(0, () => {
      if (pendingControl !== pending) return;
      pendingControl = undefined;
      const state = options.readStory();
      const current = controlStep(state);
      if (current?.episodeId !== episodeId || current.commandId !== commandId) return;

      const result = commandId === null
        ? advanceEpisode(game, state, episodeId)
        : stepStory(game, state, { episodeId, commandId });
      if (result.status !== "applied") {
        options.reportRejection?.(result.reason);
        return;
      }
      publish(result.state);
    });
    const pending: PendingControl = { episodeId, commandId, cancel };
    pendingControl = pending;
  }

  function getRoute(state: StoryStateV1, availableChats: readonly AvailableChat[]): StoryRoute {
    const command = getNextStoryCommand(game, state);
    if (command?.type === "message" || command?.type === "choice") {
      const chat = availableChats.find(({ id }) => id === command.chat_id);
      if (!chat) return { status: "blocked", reason: "CHAT_LOCKED" };
      if (command.type === "message" && command.media_id !== undefined) {
        return { status: "blocked", reason: "UNSUPPORTED_ATTACHMENT" };
      }
      return { status: "chat", chat, waitingForChat: openChatId() !== chat.id };
    }
    const lastChatId = lastMessageChat(state);
    const chat = availableChats.find(({ id }) => id === lastChatId);
    if (chat && (command || state.status === "episode-completed")) {
      return { status: "chat", chat, waitingForChat: openChatId() !== chat.id };
    }
    return { status: "idle" };
  }

  return {
    update(next: PhoneContext, messageSpeed: number, enableAutoReplies: boolean): boolean {
      if (next.screen === "chat" && !getAvailableChats(game, options.readStory()).some(({ id }) => id === next.chatId)) {
        return false;
      }
      if (!Number.isFinite(messageSpeed) || messageSpeed <= 0) {
        throw new RangeError("Скорость сообщений должна быть конечной и положительной.");
      }
      context = { ...next };
      speed = messageSpeed;
      autoReplies = enableAutoReplies;
      refresh();
      return true;
    },
    getView() {
      const state = options.readStory();
      const availableChats = getAvailableChats(game, state);
      const route = getRoute(state, availableChats);
      return {
        context: { ...context },
        availableChats,
        route,
        choice: route.status === "chat" && !route.waitingForChat ? getPendingChoice(game, state) : undefined,
      } as const;
    },
    getChatHistory(chatId: string): readonly StoryMessageV1[] {
      const state = options.readStory();
      if (!getAvailableChats(game, state).some(({ id }) => id === chatId)) return [];
      return state.messages.filter(({ chat_id }) => chat_id === chatId);
    },
    accelerate: scheduler.accelerate,
    send: scheduler.send,
    selectChoice: scheduler.selectChoice,
    reset() {
      context = { screen: "home" };
      stopControl();
      scheduler.reset();
    },
  };
}
