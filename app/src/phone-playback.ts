import type { GameMediaResolver, GameMediaResource } from "./game-media.ts";
import { isSocialCommand, isStoryTransfer } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { mergeStoryMediaReceipts, restoreMediaCollection } from "./media-collection.ts";
import { createMessageScheduler } from "./message-scheduler.ts";
import {
  advanceEpisode, getAvailableChats, getNextStoryCommand, getPendingChoice, isValidStoryState, stepStory, subscribeToSocialProfile,
  type StoryMessageV1, type StoryStateV1,
} from "./story-execution.ts";
import { getSocialCatalog, getSocialFeed, getSocialSubscriptions, getSubscribedSocialPublication } from "./story-social.ts";

type PlaybackOptions = Omit<Parameters<typeof createMessageScheduler>[1], "commitStory"> & {
  readonly commitStory: (state: StoryStateV1, collectionChanged: boolean) => void;
  readonly media?: Pick<GameMediaResolver, "resolve">;
  readonly initialCollection?: unknown;
};

export type PhoneContext =
  | { readonly screen: "home" | "messenger" | "settings" | "gallery" | "blocked" }
  | { readonly screen: "chat"; readonly chatId: string }
  | { readonly screen: "social"; readonly appId: string };

export type SocialSubscriptionAction = Readonly<{ appId: string; profileId: string; contextToken: symbol }>;

export type SocialPublicationNotification = Readonly<{
  key: symbol;
  appId: string;
  postId: string;
  profileId: string;
  publishedAtMinutes: number;
  title: string;
}>;

type ControlStep = { readonly episodeId: string; readonly commandId: string | null };
type PendingControl = ControlStep & { readonly cancel: () => void };
type AvailableChat = ReturnType<typeof getAvailableChats>[number];
type StoryRoute =
  | { readonly status: "idle" }
  | { readonly status: "chat"; readonly chat: AvailableChat; readonly waitingForChat: boolean }
  | { readonly status: "blocked"; readonly reason: "CHAT_LOCKED" | "ACTION_WAIT_UNSUPPORTED" };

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
  collect(initialStory);

  let context: PhoneContext = { screen: "home" };
  let socialContextToken: symbol | undefined;
  let socialNotification: SocialPublicationNotification | undefined;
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
    collect(state, state.messages.slice(-1));
    options.commitStory(state, collection !== previousCollection);
    refresh();
  }

  function collect(state: StoryStateV1, messages?: readonly StoryMessageV1[]) {
    collection = mergeStoryMediaReceipts(game, state, collection, collectibleIds, messages);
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
    if (command?.type === "advance_time" || command?.type === "unlock_chat" ||
        command?.type === "update_variables" || isStoryTransfer(command) || isSocialCommand(command)) return state.cursor;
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

      const command = getNextStoryCommand(game, state);
      const result = commandId === null
        ? advanceEpisode(game, state, episodeId)
        : stepStory(game, state, { episodeId, commandId });
      if (result.status !== "applied") {
        options.reportRejection?.(result.reason);
        return;
      }
      if (command?.type === "publish_social_post" &&
          result.state.social.publications.length > state.social.publications.length) {
        const publication = getSubscribedSocialPublication(game.social, result.state.social, command.app_id, command.post_id);
        if (publication) socialNotification = Object.freeze({ ...publication, key: Symbol() });
      }
      publish(result.state);
    });
    const pending: PendingControl = { episodeId, commandId, cancel };
    pendingControl = pending;
  }

  function getRoute(state: StoryStateV1, availableChats: readonly AvailableChat[]): StoryRoute {
    const command = getNextStoryCommand(game, state);
    if (command?.type === "wait_for_action") return { status: "blocked", reason: "ACTION_WAIT_UNSUPPORTED" };
    if (command?.type === "message" || command?.type === "choice") {
      const chat = availableChats.find(({ id }) => id === command.chat_id);
      if (!chat) return { status: "blocked", reason: "CHAT_LOCKED" };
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
    socialContextToken = undefined;
    socialNotification = undefined;
    stopControl();
    scheduler.reset();
  }

  return {
    update(next: PhoneContext, messageSpeed: number, enableAutoReplies: boolean): boolean {
      if (next.screen === "chat" && !getAvailableChats(game, options.readStory()).some(({ id }) => id === next.chatId)) {
        return false;
      }
      if (next.screen === "social" && !game.social?.apps.some(({ id }) => id === next.appId)) return false;
      if (!Number.isFinite(messageSpeed) || messageSpeed <= 0) {
        throw new RangeError("Скорость сообщений должна быть конечной и положительной.");
      }
      if (next.screen !== "social") socialContextToken = undefined;
      else if (context.screen !== "social" || context.appId !== next.appId) socialContextToken = Symbol();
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
        ...(socialContextToken === undefined ? {} : { socialContextToken }),
        availableChats,
        route,
        socialNotification,
        choice: route.status === "chat" && !route.waitingForChat ? getPendingChoice(game, state) : undefined,
      } as const;
    },
    dismissSocialNotification(key: symbol): boolean {
      if (!socialNotification || socialNotification.key !== key) return false;
      socialNotification = undefined;
      return true;
    },
    activateSocialNotification(key: symbol): Readonly<{ appId: string; postId: string }> | undefined {
      if (!socialNotification || socialNotification.key !== key) return undefined;
      const { appId, postId, profileId } = socialNotification;
      const publication = getSubscribedSocialPublication(game.social, options.readStory().social, appId, postId);
      if (publication?.profileId !== profileId) return undefined;
      socialNotification = undefined;
      return { appId, postId };
    },
    getSocialView(appId: string) {
      const { social } = options.readStory();
      return {
        catalog: getSocialCatalog(game.social, social, appId),
        subscriptions: getSocialSubscriptions(game.social, social, appId),
        feed: getSocialFeed(game.social, social, appId),
      } as const;
    },
    getSocialAttachment(appId: string, postId: string, mediaId: string): GameMediaResource | undefined {
      const { social } = options.readStory();
      const post = getSocialFeed(game.social, social, appId).find((entry) => entry.postId === postId);
      if (post?.mediaIds.includes(mediaId)) return options.media?.resolve(mediaId);
    },
    subscribeToSocialProfile({ appId, profileId, contextToken }: SocialSubscriptionAction): boolean {
      if (context.screen !== "social" || context.appId !== appId || contextToken !== socialContextToken) return false;
      const result = subscribeToSocialProfile(game, options.readStory(), appId, profileId);
      if (result.status !== "applied") return false;
      publish(result.state);
      return true;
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
      collect(snapshot);
      options.commitStory(snapshot, collection !== previousCollection);
      return true;
    },
    accelerate: scheduler.accelerate,
    send: scheduler.send,
    selectChoice: scheduler.selectChoice,
    reset,
  };
}
