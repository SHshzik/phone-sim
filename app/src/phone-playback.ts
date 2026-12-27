import type { GameMediaResolver, GameMediaResource } from "./game-media.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { mergeMediaReceipts, restoreMediaCollection } from "./media-collection.ts";
import { createMessageScheduler } from "./message-scheduler.ts";
import {
  advanceEpisode, choiceHasVariableEffects, getAvailableChats, getNextStoryCommand, getPendingChoice, isValidStoryState, stepStory,
  type StoryMessageV1, type StoryStateV1,
} from "./story-execution.ts";

type PlaybackOptions = Omit<Parameters<typeof createMessageScheduler>[1], "commitStory"> & {
  readonly commitStory: (state: StoryStateV1, collectionChanged: boolean) => void;
  readonly media?: Pick<GameMediaResolver, "resolve">;
  readonly initialCollection?: unknown;
};

export type PhoneContext =
  | { readonly screen: "home" | "messenger" | "settings" | "gallery" | "blocked" }
  | { readonly screen: "chat"; readonly chatId: string };

type ControlStep = { readonly episodeId: string; readonly commandId: string | null };
type PendingControl = ControlStep & { readonly cancel: () => void };
type AvailableChat = ReturnType<typeof getAvailableChats>[number];
type StoryRoute =
  | { readonly status: "idle" }
  | { readonly status: "chat"; readonly chat: AvailableChat; readonly waitingForChat: boolean }
  | { readonly status: "blocked"; readonly reason: "CHAT_LOCKED" | "UNSUPPORTED_VARIABLE_EFFECTS" };

export type GallerySlot = { readonly key: string; readonly group?: string } & (
  | { readonly status: "locked" }
  | { readonly status: "opened"; readonly resource: GameMediaResource }
);

function lastMessageChat(state: StoryStateV1): string | undefined {
  return state.messages[state.messages.length - 1]?.chat_id;
}

export function createPhonePlayback(game: ValidatedGamePackageV1, options: PlaybackOptions) {
  if (game.media?.length && !options.media) throw new Error("Для пакета с медиа требуется локальный резолвер.");
  const collectible = (game.media ?? []).filter(({ collectible }) => collectible);
  const collectibleIds = new Set(collectible.map(({ id }) => id));
  const initialStory = options.readStory();
  if (!isValidStoryState(game, initialStory)) throw new Error("Некорректное состояние прохождения.");
  let collection = restoreMediaCollection(game.manifest.id, collectibleIds, options.initialCollection);
  collect(initialStory.messages);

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
    // A successful step appends at most one message. Merging the last receipt is idempotent.
    const previousCollection = collection;
    collect(state.messages.slice(-1));
    options.commitStory(state, collection !== previousCollection);
    refresh();
  }

  function collect(messages: readonly StoryMessageV1[]) {
    collection = mergeMediaReceipts(collection, collectibleIds, game.manifest.player_character_id, messages);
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
    if (command?.type === "update_variables") return { status: "blocked", reason: "UNSUPPORTED_VARIABLE_EFFECTS" };
    if (command?.type === "message" || command?.type === "choice") {
      const chat = availableChats.find(({ id }) => id === command.chat_id);
      if (!chat) return { status: "blocked", reason: "CHAT_LOCKED" };
      if (command.type === "choice" && choiceHasVariableEffects(command.options)) {
        return { status: "blocked", reason: "UNSUPPORTED_VARIABLE_EFFECTS" };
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

  function getChatHistory(chatId: string): readonly StoryMessageV1[] {
    const state = options.readStory();
    if (!getAvailableChats(game, state).some(({ id }) => id === chatId)) return [];
    return state.messages.filter(({ chat_id }) => chat_id === chatId);
  }

  function getGalleryResource(key: string): GameMediaResource | undefined {
    if (collection.openedMediaIds.includes(key)) return options.media?.resolve(key);
  }

  function reset() {
    context = { screen: "home" };
    stopControl();
    scheduler.reset();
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
    getChatHistory,
    getMessageAttachment(chatId: string, messageId: string): GameMediaResource | undefined {
      const id = getChatHistory(chatId).find(({ message_id }) => message_id === messageId)?.media_id;
      if (id !== undefined) return options.media?.resolve(id);
    },
    getCollection() {
      return collection;
    },
    getGallery(): readonly GallerySlot[] {
      const opened = new Set(collection.openedMediaIds);
      return collectible.map(({ id, gallery_group }) => {
        const slot = { key: id, ...(gallery_group === undefined ? {} : { group: gallery_group }) };
        const resource = opened.has(id) ? options.media?.resolve(id) : undefined;
        return resource ? { ...slot, status: "opened", resource } : { ...slot, status: "locked" };
      });
    },
    getGalleryResource,
    replaceStory(snapshot: unknown): boolean {
      if (!isValidStoryState(game, snapshot)) return false;
      reset();
      const previousCollection = collection;
      collect(snapshot.messages);
      options.commitStory(snapshot, collection !== previousCollection);
      return true;
    },
    accelerate: scheduler.accelerate,
    send: scheduler.send,
    selectChoice: scheduler.selectChoice,
    reset,
  };
}
