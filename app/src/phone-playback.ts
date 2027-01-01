import { getContactDestination, getContactView } from "./contact-view.ts";
import type { GameMediaResolver, GameMediaResource } from "./game-media.ts";
import { isMessageEvent, isSocialCommand, isStoryTransfer } from "./game-package.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { mergeStoryMediaReceipts, restoreMediaCollection } from "./media-collection.ts";
import { createMessageScheduler } from "./message-scheduler.ts";
import { createRollbackHistory, type RollbackTicket } from "./rollback-history.ts";
import {
  advanceEpisode, confirmSocialPostView, continueSocialCommentStory, getAvailableChats, getChatMessageViews,
  getDeletedMessageOriginal, getMessageConditionResult, getMessageView, getNextStoryCommand, getPendingChoice,
  getPollResults, getStoryControlChatId,
  inspectActionWait, isValidStoryState, setSocialPostLiked, stepStory, submitSocialComment, subscribeToSocialProfile, voteSocialPoll,
  type SocialCommentRejection, type StoryCursorV1, type StoryMessageV1, type StoryStateV1,
} from "./story-execution.ts";
import {
  findSubscribedPublication, getAccessibleSocialPost, getSocialCatalog, getSocialFeed, getSocialSubscriptions, getSubscribedSocialPublication,
} from "./story-social.ts";

type PlaybackOptions = Omit<Parameters<typeof createMessageScheduler>[1], "commitStory" | "captureCommit"> & {
  readonly commitStory: (state: StoryStateV1, collectionChanged: boolean, kind?: "rollback" | "replace") => void;
  readonly media?: Pick<GameMediaResolver, "resolve" | "resolveContactAvatars">;
  readonly initialCollection?: unknown;
  readonly readBlur?: () => boolean;
};

export type PhoneContext =
  | { readonly screen: "home" | "messenger" | "settings" | "gallery" | "contacts" | "blocked" }
  | { readonly screen: "chat"; readonly chatId: string }
  | { readonly screen: "social"; readonly appId: string; readonly postId?: string };

export type SocialSubscriptionAction = Readonly<{ appId: string; profileId: string; contextToken: symbol }>;
export type SocialPostViewAction = Readonly<{ appId: string; postId: string; contextToken: symbol }>;
export type SocialPostLikeAction = SocialPostViewAction & Readonly<{ liked: boolean }>;
export type SocialCommentAction = SocialPostViewAction & Readonly<{ optionId: string }>;
export type SocialCommentStoryAction = SocialCommentAction & Readonly<{ nodeId: string }>;
export type SocialCommentSubmission = Readonly<
  | { status: "applied" }
  | { status: "rejected"; reason: SocialCommentRejection | "INVALID_SOCIAL_CONTEXT" }
>;
export type ContactNavigation = Readonly<{ contactId: string; linkId: string; contextToken: symbol }>;
export type MetaMessageAction = Readonly<{ chatId: string; messageId: string; contextToken: symbol }>;
type ChatAccess = Readonly<{ cursor: StoryCursorV1; contextToken: symbol }>;
export type ActionWaitNavigation = ChatAccess;
export type PollAction = ChatAccess & Readonly<{ chatId: string; messageId: string; optionId: string }>;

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
  | { readonly status: "blocked"; readonly reason: "CHAT_LOCKED" | "ACTION_WAIT_TARGET_UNAVAILABLE" | "INVALID_VARIABLE_CONDITION" };

export type GallerySlot = { readonly key: string; readonly group?: string } & (
  | { readonly status: "locked" }
  | { readonly status: "opened"; readonly resource: GameMediaResource }
);

export function createPhonePlayback(game: ValidatedGamePackageV1, options: PlaybackOptions) {
  if (game.media?.length && !options.media) throw new Error("Для пакета с медиа требуется локальный резолвер.");
  const collectible = (game.media ?? []).filter(({ collectible }) => collectible);
  const collectibleIds = new Set(collectible.map(({ id }) => id));
  const initialStory = options.readStory();
  if (!isValidStoryState(game, initialStory)) throw new Error("Некорректное состояние прохождения.");
  const history = createRollbackHistory(game, initialStory);
  let collection = restoreMediaCollection(game.manifest.id, collectibleIds, options.initialCollection);
  collect(initialStory);

  let context: PhoneContext = { screen: "home" };
  let contactContextToken: symbol | undefined;
  let socialContextToken: symbol | undefined;
  let chatAccess: { cursor: ControlStep; contextToken: symbol } | undefined;
  let metaViewer: { chatId: string; messageId: string; token: symbol } | undefined;
  let socialNotification: SocialPublicationNotification | undefined;
  let speed = 1;
  let autoReplies = false;
  let accelerateRead = false;
  let pendingControl: PendingControl | undefined;
  let rollbackPauseToken: symbol | undefined;

  const scheduler = createMessageScheduler(game, {
    ...options,
    commitStory: (state) => publish(capture(), state),
    captureCommit: () => {
      const ticket = capture();
      return (state) => publish(ticket, state);
    },
    reportRejection,
  });

  function reportRejection(reason: string) {
    if (accelerateRead) {
      accelerateRead = false;
      stopControl();
      scheduler.update(null, speed, { autoReplies });
    }
    options.reportRejection?.(reason);
  }

  function openChatId(): string | null {
    return context.screen === "chat" ? context.chatId : null;
  }

  function hasSocialContext(appId: string, token: symbol): boolean {
    return context.screen === "social" && context.appId === appId &&
      socialContextToken !== undefined && socialContextToken === token;
  }

  function hasCommentContext({ appId, postId, contextToken }: SocialCommentAction): boolean {
    return hasSocialContext(appId, contextToken) && context.screen === "social" && context.postId === postId;
  }

  function capture(): RollbackTicket {
    const state = options.readStory();
    // The standalone controller may be given an externally replaced validated snapshot.
    // Do not mix its history with that of the previous state. PersistentSession uses explicit replacement.
    if (history.capture().state !== state) history.reset(state);
    return history.capture();
  }

  function record(ticket: RollbackTicket, state: StoryStateV1): boolean {
    return ticket.state === options.readStory() && history.record(ticket, { status: "applied", state }) !== "ignored";
  }

  function commitLocal(ticket: RollbackTicket, state: StoryStateV1): boolean {
    if (!record(ticket, state)) return false;
    options.commitStory(state, false);
    return true;
  }

  function commitComment(ticket: RollbackTicket, result: ReturnType<typeof submitSocialComment>): SocialCommentSubmission {
    if (result.status === "rejected") return { status: "rejected", reason: result.reason };
    return commitLocal(ticket, result.state) ? { status: "applied" } : { status: "rejected", reason: "INVALID_SOCIAL_CONTEXT" };
  }

  function getChatToken(cursor: ControlStep): symbol {
    if (chatAccess?.cursor.episodeId !== cursor.episodeId || chatAccess.cursor.commandId !== cursor.commandId) {
      chatAccess = { cursor: { ...cursor }, contextToken: Symbol() };
    }
    return chatAccess.contextToken;
  }

  function hasChatAccess(cursor: ControlStep, contextToken: symbol): boolean {
    return chatAccess !== undefined && chatAccess.contextToken === contextToken &&
      cursor?.episodeId === chatAccess.cursor.episodeId && cursor.commandId === chatAccess.cursor.commandId;
  }

  function publish(ticket: RollbackTicket, state: StoryStateV1): boolean {
    if (!record(ticket, state)) return false;
    chatAccess = undefined;
    if (accelerateRead && !canAccelerateRead(state)) accelerateRead = false;
    // A successful step appends at most one message. Merging the last receipt is idempotent.
    const previousCollection = collection;
    collect(state, state.messages.slice(-1));
    options.commitStory(state, collection !== previousCollection);
    refresh();
    return true;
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
    const command = getNextStoryCommand(game, state);
    if (command?.type === "poll" || isMessageEvent(command)) return;
    if (command?.type === "wait_for_action") {
      if (openChatId() === command.chat_id && inspectActionWait(game, state, command).status === "satisfied") return state.cursor;
      return;
    }
    if ((command?.type === "message" && getMessageConditionResult(command, state) === false) ||
        state.status === "episode-completed" || command?.type === "advance_time" || command?.type === "unlock_chat" ||
        command?.type === "unlock_contact" || command?.type === "reveal_contact_link" ||
        command?.type === "update_variables" || isStoryTransfer(command) || isSocialCommand(command)) {
      const lastChatId = getStoryControlChatId(game, state);
      if (lastChatId === undefined ? context.screen === "messenger" : openChatId() === lastChatId) return state.cursor;
    }
  }

  function refresh() {
    // Navigation, settings or rerenders must not silently resume an undone message.
    if (rollbackPauseToken !== undefined) {
      stopControl();
      scheduler.reset();
      return;
    }
    const state = options.readStory();
    if (accelerateRead && !canAccelerateRead(state)) accelerateRead = false;
    const step = controlStep(state);
    if (!step || pendingControl?.episodeId !== step.episodeId || pendingControl.commandId !== step.commandId) {
      stopControl();
    }
    scheduler.update(openChatId(), speed, { autoReplies, accelerateRead });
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

      const ticket = capture();
      const command = getNextStoryCommand(game, state);
      const result = commandId === null
        ? advanceEpisode(game, state, episodeId)
        : stepStory(game, state, { episodeId, commandId });
      if (result.status !== "applied") {
        if (result.status === "rejected") reportRejection(result.reason);
        return;
      }
      if (command?.type === "publish_social_post" &&
          result.state.social.publications.length > state.social.publications.length) {
        const publication = getSubscribedSocialPublication(game.social, result.state.social, command.app_id, command.post_id);
        if (publication) socialNotification = Object.freeze({ ...publication, key: Symbol() });
      }
      publish(ticket, result.state);
    });
    const pending: PendingControl = { episodeId, commandId, cancel };
    pendingControl = pending;
  }

  function getRoute(state: StoryStateV1, availableChats: readonly AvailableChat[],
    command: ReturnType<typeof getNextStoryCommand>, wait: ReturnType<typeof inspectActionWait> | undefined): StoryRoute {
    if (wait?.status === "blocked") return wait;
    const matches = command?.type === "message" ? getMessageConditionResult(command, state) : true;
    if (matches === undefined) return { status: "blocked", reason: "INVALID_VARIABLE_CONDITION" };
    if (matches && (isMessageEvent(command) || command?.type === "message" || command?.type === "choice" ||
        command?.type === "poll" || command?.type === "wait_for_action")) {
      const chat = availableChats.find(({ id }) => id === command.chat_id);
      if (!chat) return { status: "blocked", reason: "CHAT_LOCKED" };
      return { status: "chat", chat, waitingForChat: openChatId() !== chat.id };
    }
    if (!command && state.status !== "episode-completed") return { status: "idle" };
    const lastChatId = getStoryControlChatId(game, state);
    const chat = availableChats.find(({ id }) => id === lastChatId);
    if (chat) {
      return { status: "chat", chat, waitingForChat: openChatId() !== chat.id };
    }
    return { status: "idle" };
  }

  function getChatHistory(chatId: string) {
    return getChatMessageViews(game, options.readStory(), chatId);
  }

  function allowsReadAcceleration(route: StoryRoute, command: ReturnType<typeof getNextStoryCommand>): boolean {
    return rollbackPauseToken === undefined && route.status === "chat" && !route.waitingForChat &&
      command?.type !== "poll" && command?.type !== "wait_for_action" &&
      !(command?.type === "choice" && command.options.length > 1);
  }

  function canAccelerateRead(state: StoryStateV1): boolean {
    if (openChatId() === null) return false;
    const command = getNextStoryCommand(game, state);
    return allowsReadAcceleration(getRoute(state, getAvailableChats(game, state), command, undefined), command);
  }

  function metaContent(chatId: string, messageId: string) {
    const original = getDeletedMessageOriginal(game, options.readStory(), messageId);
    if (!original || original.chat_id !== chatId) return;
    const resource = original.media_id === undefined ? undefined : options.media?.resolve(original.media_id);
    if (resource?.collectible && !collection.openedMediaIds.includes(resource.id)) return;
    const attachment = resource && Object.freeze({
      id: resource.id, kind: resource.kind, url: resource.url, mimeType: resource.mimeType,
      nsfw: resource.nsfw, blur: resource.nsfw && (options.readBlur?.() ?? true),
    });
    return Object.freeze({ chatId, messageId, text: original.text, ...(original.forwarded === undefined ? {} : { forwarded: original.forwarded }), attachment });
  }

  function getGalleryResource(key: string): GameMediaResource | undefined {
    if (collection.openedMediaIds.includes(key)) return options.media?.resolve(key);
  }

  /** Only a static received image, or an independently unlocked collection item.
   * In particular, a deleted-only attachment and an outgoing-only image cannot be chosen.
   * Resolve after checking access, never trust an ID/URL from persisted preferences. */
  function getWallpaperResource(id: string): GameMediaResource | undefined {
    if (!game.media?.some(entry => entry.id === id && entry.kind === "image")) return;
    if (collection.openedMediaIds.includes(id)) return options.media?.resolve(id);
    const state = options.readStory();
    const available = new Set(getAvailableChats(game, state).map(chat => chat.id));
    if (state.messages.some(message => {
      if (message.media_id !== id || message.sender_id === game.manifest.player_character_id || !available.has(message.chat_id)) return false;
      const view = getMessageView(game, state, message.message_id);
      return view !== undefined && (!("deleted" in view) || !view.deleted);
    })) {
      return options.media?.resolve(id);
    }
  }

  function clearPlayback() {
    rollbackPauseToken = undefined;
    accelerateRead = false;
    metaViewer = undefined;
    context = { screen: "home" };
    contactContextToken = undefined;
    socialContextToken = undefined;
    chatAccess = undefined;
    socialNotification = undefined;
    stopControl();
    scheduler.reset();
  }

  function reset() {
    clearPlayback();
    history.reset(options.readStory());
  }

  function pausedRoute(state: StoryStateV1) {
    const command = getNextStoryCommand(game, state);
    const wait = command?.type === "wait_for_action" ? inspectActionWait(game, state, command) : undefined;
    return getRoute(state, getAvailableChats(game, state), command, wait);
  }

  function canResumeRollback(route: StoryRoute): boolean {
    return rollbackPauseToken !== undefined &&
      ((route.status === "chat" && !route.waitingForChat) || (route.status === "idle" && context.screen === "messenger"));
  }

  function rewind(kind: "step" | "choice", token: symbol): ({ screen: "chat"; chatId: string } | { screen: "messenger" }) | undefined {
    const state = options.readStory();
    if (openChatId() === null || !hasChatAccess(state.cursor, token)) return;
    capture();
    const point = kind === "step" ? history.previousStep() : history.previousChoice();
    if (!point) return;
    // Resolve the target against the restored state before revoking the old UI and all timers.
    const route = pausedRoute(point.state);
    const next = route.status === "chat" ? { screen: "chat" as const, chatId: route.chat.id }
      : { screen: "messenger" as const };
    clearPlayback();
    const restored = kind === "step" ? history.rewindStep() : history.rewindChoice();
    if (!restored) throw new Error("Контрольная точка отката недоступна.");
    context = next;
    rollbackPauseToken = Symbol();
    options.commitStory(restored.state, false, "rollback");
    return next;
  }

  function checkSpeed(messageSpeed: number) {
    if (!Number.isFinite(messageSpeed) || messageSpeed <= 0) {
      throw new RangeError("Скорость сообщений должна быть конечной и положительной.");
    }
  }

  function applyReadingSettings(messageSpeed: number, enableAutoReplies: boolean) {
    if (speed !== messageSpeed || autoReplies !== enableAutoReplies) chatAccess = undefined;
    speed = messageSpeed;
    autoReplies = enableAutoReplies;
    refresh();
  }

  return {
    rewindStep: (token: symbol) => rewind("step", token),
    rewindChoice: (token: symbol) => rewind("choice", token),
    resumeRollback(token: symbol): boolean {
      if (token !== rollbackPauseToken || !canResumeRollback(pausedRoute(options.readStory()))) return false;
      rollbackPauseToken = undefined;
      chatAccess = undefined;
      refresh();
      return true;
    },
    // A failed slot switch can have committed a monotonically expanded collection already.
    // Keep the existing playback/history and pause in that case, rather than recreating the controller.
    mergeCollectionSnapshot(snapshot: unknown) {
      const incoming = restoreMediaCollection(game.manifest.id, collectibleIds, snapshot);
      collection = restoreMediaCollection(game.manifest.id, collectibleIds, {
        gameId: game.manifest.id,
        openedMediaIds: [...new Set([...collection.openedMediaIds, ...incoming.openedMediaIds])],
      });
      // Match the former controller-recreation behavior (fresh timers/context) without losing history.
      const wasPaused = rollbackPauseToken !== undefined;
      clearPlayback();
      if (wasPaused) rollbackPauseToken = Symbol();
    },
    toggleReadAcceleration(chatId: string): boolean {
      if (openChatId() !== chatId || (!accelerateRead && !canAccelerateRead(options.readStory()))) return false;
      accelerateRead = !accelerateRead;
      stopControl();
      refresh();
      return true;
    },
    updateReading(messageSpeed: number, enableAutoReplies: boolean) {
      checkSpeed(messageSpeed);
      applyReadingSettings(messageSpeed, enableAutoReplies);
    },
    update(next: PhoneContext, messageSpeed: number, enableAutoReplies: boolean): boolean {
      if (next.screen === "contacts" && !game.contacts) return false;
      if (next.screen === "chat" && !getAvailableChats(game, options.readStory()).some(({ id }) => id === next.chatId)) {
        return false;
      }
      if (next.screen === "social" && (!game.social?.apps.some(({ id }) => id === next.appId) ||
          (next.postId !== undefined && !findSubscribedPublication(game.social, options.readStory().social, next.appId, next.postId)))) {
        return false;
      }
      checkSpeed(messageSpeed);
      if (next.screen !== "contacts") contactContextToken = undefined;
      else if (context.screen !== "contacts") contactContextToken = Symbol();
      if (next.screen !== "social") socialContextToken = undefined;
      else if (context.screen !== "social" || context.appId !== next.appId || context.postId !== next.postId) {
        socialContextToken = Symbol();
      }
      if (next.screen !== "chat" || openChatId() !== next.chatId) {
        chatAccess = undefined;
        accelerateRead = false;
      }
      metaViewer = undefined;
      context = { ...next };
      applyReadingSettings(messageSpeed, enableAutoReplies);
      return true;
    },
    openMetaViewer({ chatId, messageId, contextToken }: MetaMessageAction): symbol | undefined {
      if (openChatId() !== chatId || !chatAccess || chatAccess.contextToken !== contextToken ||
          getChatToken(options.readStory().cursor) !== contextToken || !metaContent(chatId, messageId)) return;
      chatAccess = undefined;
      context = { screen: "blocked" };
      metaViewer = { chatId, messageId, token: Symbol() };
      refresh();
      return metaViewer.token;
    },
    readMetaViewer(token: symbol) {
      if (metaViewer && metaViewer.token === token) return metaContent(metaViewer.chatId, metaViewer.messageId);
    },
    closeMetaViewer(token: symbol): boolean {
      if (!metaViewer || metaViewer.token !== token) return false;
      context = { screen: "chat", chatId: metaViewer.chatId };
      metaViewer = undefined;
      refresh();
      return true;
    },
    getView() {
      capture();
      const state = options.readStory();
      const availableChats = getAvailableChats(game, state);
      const command = getNextStoryCommand(game, state);
      const wait = command?.type === "wait_for_action" ? inspectActionWait(game, state, command) : undefined;
      const route = getRoute(state, availableChats, command, wait);
      return {
        context: { ...context },
        ...(openChatId() === null ? {} : { chatContextToken: getChatToken(state.cursor) }),
        ...(contactContextToken === undefined ? {} : { contactContextToken }),
        ...(socialContextToken === undefined ? {} : { socialContextToken }),
        availableChats,
        route,
        socialNotification,
        rollback: {
          canStep: openChatId() !== null && history.previousStep() !== undefined,
          canChoice: openChatId() !== null && history.previousChoice() !== undefined,
          paused: rollbackPauseToken !== undefined,
          resumeToken: rollbackPauseToken,
          canResume: canResumeRollback(route),
        },
        accelerateRead,
        canAccelerateRead: allowsReadAcceleration(route, command),
        actionWait: rollbackPauseToken === undefined && wait && wait.status !== "blocked" && command?.type === "wait_for_action" && state.status === "ready" ? {
          ...wait,
          action: { ...command.action } as Readonly<typeof command.action>,
          chatId: command.chat_id,
          cursor: { ...state.cursor },
          ...(openChatId() === command.chat_id ? { contextToken: getChatToken(state.cursor) } : {}),
        } as const : undefined,
        choice: rollbackPauseToken === undefined && command?.type === "choice" && route.status === "chat" && !route.waitingForChat
          ? getPendingChoice(game, state) : undefined,
        choiceSeriesContinuation: scheduler.isChoiceSeriesContinuation(state),
        acceleratedChoice: accelerateRead && command?.type === "choice" &&
          scheduler.isAcceleratedChoice(getPendingChoice(game, state)),
        poll: rollbackPauseToken === undefined && command?.type === "poll" && route.status === "chat" && !route.waitingForChat && state.status === "ready"
          ? Object.freeze({ ...command, cursor: Object.freeze({ ...state.cursor }), contextToken: getChatToken(state.cursor) })
          : undefined,
      } as const;
    },
    getContactView: () => getContactView(game, options.readStory(), options.media),
    getContactDestination({ contactId, linkId, contextToken }: ContactNavigation) {
      if (context.screen !== "contacts" || !contactContextToken || contextToken !== contactContextToken) return;
      return getContactDestination(game, options.readStory(), contactId, linkId);
    },
    getActionWaitDestination({ cursor, contextToken }: ActionWaitNavigation) {
      if (rollbackPauseToken !== undefined || !hasChatAccess(cursor, contextToken)) return undefined;
      const state = options.readStory();
      if (state.cursor.episodeId !== cursor.episodeId || state.cursor.commandId !== cursor.commandId) return undefined;
      const command = getNextStoryCommand(game, state);
      if (command?.type !== "wait_for_action" || openChatId() !== command.chat_id) return undefined;
      const wait = inspectActionWait(game, state, command);
      if (wait.status === "required") return wait.destination;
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
      const entry = findSubscribedPublication(game.social, social, appId, postId);
      if (entry?.post.media_ids.includes(mediaId)) return options.media?.resolve(mediaId);
    },
    getSocialPost(appId: string, postId: string) {
      return getAccessibleSocialPost(game.social, options.readStory().social, appId, postId);
    },
    confirmSocialPostView({ appId, postId, contextToken }: SocialPostViewAction): boolean {
      if (!hasSocialContext(appId, contextToken)) return false;
      const ticket = capture();
      const result = confirmSocialPostView(game, ticket.state, appId, postId);
      return result.status === "applied" && commitLocal(ticket, result.state);
    },
    setSocialPostLiked({ appId, postId, liked, contextToken }: SocialPostLikeAction): boolean {
      if (!hasSocialContext(appId, contextToken) || context.screen !== "social" ||
          (context.postId !== undefined && context.postId !== postId)) return false;
      const ticket = capture();
      const result = setSocialPostLiked(game, ticket.state, appId, postId, liked);
      return result.status === "applied" && commitLocal(ticket, result.state);
    },
    voteSocialPoll(action: SocialCommentAction): boolean {
      if (!hasCommentContext(action)) return false;
      const ticket = capture();
      const result = voteSocialPoll(game, ticket.state, action.appId, action.postId, action.optionId);
      return result.status === "applied" && commitLocal(ticket, result.state);
    },
    submitSocialComment(action: SocialCommentAction): SocialCommentSubmission {
      if (!hasCommentContext(action)) return { status: "rejected", reason: "INVALID_SOCIAL_CONTEXT" };
      const ticket = capture();
      return commitComment(ticket, submitSocialComment(game, ticket.state, action.appId, action.postId, action.optionId));
    },
    continueSocialCommentStory(action: SocialCommentStoryAction): SocialCommentSubmission {
      if (!hasCommentContext(action)) return { status: "rejected", reason: "INVALID_SOCIAL_CONTEXT" };
      const { appId, postId, nodeId, optionId } = action;
      const ticket = capture();
      return commitComment(ticket, continueSocialCommentStory(game, ticket.state, appId, postId, nodeId, optionId));
    },
    subscribeToSocialProfile({ appId, profileId, contextToken }: SocialSubscriptionAction): boolean {
      if (!hasSocialContext(appId, contextToken)) return false;
      const ticket = capture();
      const result = subscribeToSocialProfile(game, ticket.state, appId, profileId);
      return result.status === "applied" && publish(ticket, result.state);
    },
    getChatHistory,
    getPollResults(chatId: string) {
      return Object.freeze(getPollResults(game, options.readStory()).filter(result => result.chat_id === chatId));
    },
    selectPollOption({ cursor, contextToken, chatId, messageId, optionId }: PollAction): boolean {
      if (rollbackPauseToken !== undefined || openChatId() !== chatId || !hasChatAccess(cursor, contextToken)) return false;
      return scheduler.selectPollOption(cursor, chatId, messageId, optionId);
    },
    getMessageAttachment(chatId: string, messageId: string): GameMediaResource | undefined {
      const view = getMessageView(game, options.readStory(), messageId);
      if (view && !view.deleted && view.chat_id === chatId && view.media_id !== undefined) {
        return options.media?.resolve(view.media_id);
      }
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
    getWallpaperResource,
    replaceStory(snapshot: unknown): boolean {
      if (!isValidStoryState(game, snapshot)) return false;
      clearPlayback();
      history.reset(snapshot);
      const previousCollection = collection;
      collect(snapshot);
      options.commitStory(snapshot, collection !== previousCollection, "replace");
      return true;
    },
    accelerate(cursor: StoryCursorV1, contextToken?: symbol) {
      if (rollbackPauseToken !== undefined || (contextToken !== undefined && !hasChatAccess(cursor, contextToken))) return false;
      return scheduler.accelerate(cursor);
    },
    send(cursor: StoryCursorV1, contextToken?: symbol) {
      if (rollbackPauseToken !== undefined || (contextToken !== undefined && !hasChatAccess(cursor, contextToken))) return false;
      return scheduler.send(cursor);
    },
    selectChoice(cursor: StoryCursorV1, optionId: string, contextToken?: symbol) {
      if (rollbackPauseToken !== undefined || (contextToken !== undefined && !hasChatAccess(cursor, contextToken))) return false;
      return scheduler.selectChoice(cursor, optionId);
    },
    reset,
  };
}
