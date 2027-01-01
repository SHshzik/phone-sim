import { useUILocale, UILocaleProvider, type Translate } from "./ui-locale.tsx";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type PointerEvent } from "react";
import { isMessageEvent } from "./game-package.ts";
import type { GameMediaResolver, GameMediaResource } from "./game-media.ts";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { GameDialog, GameSaves, InitialPlayerName } from "./GameSaves.tsx";
import { listStoryStartPoints } from "./story-start.ts";
import { AppTile, Avatar, ContactList, ContactsIcon, ForwardedMessages, MessageBody, PollPrompt, PollResult } from "./PhoneCards.tsx";
import { GameSocial } from "./GameSocial.tsx";
import type { PhoneTheme, GameFontSize } from "./save-data.ts";
import type { PersistentSession } from "./persistent-session.ts";
import type { GallerySlot } from "./phone-playback.ts";
import { formatStoryMinutes, getMessageConditionResult, getNextStoryCommand, getPendingChoice, getStoryTime, type StoryCursorV1 } from "./story-execution.ts";
import { formatStoryDay } from "./story-calendar.ts";
import { formatChatPause } from "./story-duration.ts";
import { openSocialTarget, type SocialScreen } from "./social-navigation.ts";
import { getSocialApps, hasUnreadSocialPosts } from "./story-social.ts";
import { useChatScroll } from "./useChatScroll.ts";
import { useMessageEntrance } from "./useMessageEntrance.ts";
import "./App.css";

type Screen = { screen: "home" | "messenger" | "settings" | "gallery" | "contacts" }
  | { screen: "chat"; chatId: string } | SocialScreen;
type ChatGesture = { token: symbol; cursor: StoryCursorV1; x: number; y: number; scrollTop: number };
export type CloseState = { status: "pending" } | {
  status: "error";
  error: unknown;
  retry: () => void;
  cancel: () => void;
};

type ImageProps = {
  resource: Pick<GameMediaResource, "id" | "kind" | "url" | "nsfw">;
  blur: boolean;
  decodeError: GameMediaResolver["decodeError"];
};

function mediaLabel(resource: Pick<ImageProps["resource"], "kind">, t: Translate) {
  return resource.kind === "gif" ? "GIF" : t("Изображение");
}

function MediaImage({ resource, blur, decodeError, reveal }: ImageProps & { reveal?: () => void }) {
  const { t } = useUILocale();
  const [failed, setFailed] = useState(false);
  return (
    <div className="game-media-frame">
      {failed ? <span className="game-media-error" role="alert">{decodeError(resource.id).message}</span> :
        <><img src={resource.url} alt={mediaLabel(resource, t)}
          className={blur && resource.nsfw ? "game-media-blurred" : undefined}
          draggable={false} onError={() => setFailed(true)} />
          {reveal && <button type="button" className="game-viewer-reveal" onClick={reveal}>
            <span>{"" + t("Снять размытие") + ""}</span>
          </button>}
        </>}
    </div>
  );
}

type MetaContent = NonNullable<ReturnType<PersistentSession["readMetaViewer"]>>;

export function MediaViewer({ close, resource, blur, decodeError, meta, caption, formatText = text => text, setHomeWallpaper, wallpaperChats, setChatWallpaper }: Omit<ImageProps, "resource"> & {
  resource?: GameMediaResource;
  meta?: MetaContent;
  caption?: string;
  formatText?: (text: string) => string;
  close: () => void;
  setHomeWallpaper?: () => void;
  wallpaperChats?: readonly { id: string; title: string }[];
  setChatWallpaper?: (id: string) => void;
}) {
  const { t } = useUILocale();
  const image = meta ? meta.attachment : resource;
  const [revealed, setRevealed] = useState(false);
  const [wallpaperChat, setWallpaperChat] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const blurred = !revealed && Boolean(image?.nsfw && (meta?.attachment?.blur ?? blur));
  const text = meta ? meta.text : caption;

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog className="viewer game-viewer" ref={dialog} aria-label={meta ? t("Удалённое сообщение") : t("Просмотр медиа")}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}>
      <div className="game-viewer-header">
        <button type="button" className="game-viewer-close" aria-label={t("Закрыть")} ref={closeButton} onClick={close}>
          <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round">
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
      {image && <MediaImage resource={image} blur={blurred} decodeError={decodeError}
        reveal={blurred ? () => {
          closeButton.current?.focus();
          setRevealed(true);
        } : undefined} />}
      {setHomeWallpaper && !meta && <button className="game-wallpaper-action" type="button" onClick={setHomeWallpaper}>{t("Установить как обои")}</button>}
      {setChatWallpaper && wallpaperChats?.length && !meta ? <form className="game-chat-wallpaper-picker" onSubmit={event => {
        event.preventDefault();
        if (wallpaperChats.some(chat => chat.id === wallpaperChat)) setChatWallpaper(wallpaperChat);
      }}>
        <label>{t("Фон переписки")}<select aria-label={t("Выберите переписку")} value={wallpaperChat} onChange={event => setWallpaperChat(event.target.value)}>
          <option value="">{t("Выберите переписку")}</option>
          {wallpaperChats.map(chat => <option key={chat.id} value={chat.id}>{chat.title}</option>)}
        </select></label>
        <button type="submit" disabled={!wallpaperChat}>{t("Установить фон переписки")}</button>
      </form> : null}
      {(meta || text) && <div className="game-viewer-caption">
        {meta && <strong>{"" + t("Только для игрока · Герой этого не знает") + ""}</strong>}
        {text && <p>{text}</p>}
        {meta?.forwarded && <ForwardedMessages block={meta.forwarded} formatText={formatText} />}
      </div>}
    </dialog>
  );
}

function WallpaperLayer({ resource, blur }: { resource: GameMediaResource; blur: boolean }) {
  const [failed, setFailed] = useState(false);
  return failed ? null : <div className="game-wallpaper-layer" aria-hidden="true">
    <img src={resource.url} alt="" draggable={false} onError={() => setFailed(true)}
      className={blur && resource.nsfw ? "game-wallpaper-blurred" : undefined} />
  </div>;
}

function Gallery({ slots, open, blur, decodeError }: {
  slots: readonly GallerySlot[];
  open: (key: string) => void;
} & Omit<ImageProps, "resource">) {
  const { t } = useUILocale();
  const groups = new Map<string | undefined, GallerySlot[]>();
  for (const slot of slots) {
    const group = groups.get(slot.group);
    if (group) group.push(slot);
    else groups.set(slot.group, [slot]);
  }
  return (
    <section className="home game-gallery" aria-label={t("Коллекция")}>
      <p className="game-gallery-progress">{"" + t("Открыто") + " "}{slots.filter(({ status }) => status === "opened").length} / {slots.length}</p>
      {slots.length === 0 && <p className="game-gallery-empty">{"" + t("В коллекции пока нет медиа.") + ""}</p>}
      {[...groups].map(([group, entries]) => (
        <section key={group ?? ""}>
          {group && <h2>{group}</h2>}
          <ul className="game-gallery-grid" role="list">
            {entries.map((slot) => (
              <li key={slot.key}>
                {slot.status === "opened" ? (
                  <button type="button" className="game-media-button" aria-label={t("Открыть: {0}", mediaLabel(slot.resource, t))}
                    onClick={() => open(slot.key)}>
                    <MediaImage resource={slot.resource} blur={blur} decodeError={decodeError} />
                  </button>
                ) : <div className="game-gallery-lock" role="img" aria-label={t("Закрытый слот")}>
                  <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="6" y="10" width="12" height="10" rx="2" />
                    <path d="M9 10V7a3 3 0 0 1 6 0v3m-3 4v2" />
                  </svg>
                </div>}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}

export function GamePhone(props: Parameters<typeof GamePhoneBody>[0]) {
  useSyncExternalStore(props.session.subscribe, props.session.getRevision);
  return <UILocaleProvider language={props.session.getSettings().language ?? props.game.manifest.base_language ?? "ru"}><GamePhoneBody {...props}/></UILocaleProvider>;
}
function GamePhoneBody({ game, session: playback, media, close }: {
  game: ValidatedGamePackageV1;
  session: PersistentSession;
  media: GameMediaResolver;
  close?: CloseState;
}) {
  const { language, t } = useUILocale();
  const { decodeError, resolveCharacterAvatar } = media;
  useSyncExternalStore(playback.subscribe, playback.getRevision);
  const story = playback.getStory();
  const formatText = playback.renderText;
  const needsName = playback.needsPlayerName();
  const rejection = playback.getRejection();
  const settings = playback.getSettings();
  const homeWallpaper = playback.getHomeWallpaper();
  const { speed, autoReplies, blur, showChoiceConsequences, theme = "light", fontSize = "standard" } = settings;
  useLayoutEffect(() => {
    const root = document.documentElement;
    const previous = root.dataset.phoneTheme;
    root.dataset.phoneTheme = theme;
    return () => { if (previous === undefined) delete root.dataset.phoneTheme; else root.dataset.phoneTheme = previous; };
  }, [theme]);
  const autosave = playback.getAutosaveStatus();
  const [screen, setScreen] = useState<Screen>({ screen: "home" });
  const [contactToken, setContactToken] = useState<symbol>();
  const [, setPollToken] = useState<symbol>();
  const [, setChatToken] = useState<symbol>();
  const [socialToken, setSocialToken] = useState<symbol>();
  const [saveBusy, setSaveBusy] = useState(false);
  const [chatSettings, setChatSettings] = useState<string>();
  const [opening, setViewer] = useState<{
    session: PersistentSession; key: number; resource: GameMediaResource; caption?: string;
  }>();
  const viewerSequence = useRef(0);
  const viewer = opening?.session === playback && !playback.isSwitchingStory() ? opening : undefined;
  const [metaToken, setMetaToken] = useState<symbol>();
  const meta = metaToken && playback.readMetaViewer(metaToken);
  const gesture = useRef<ChatGesture | null>(null);
  const { availableChats, route, actionWait, socialNotification, poll, chatContextToken, choiceSeriesContinuation,
    acceleratedChoice, accelerateRead, canAccelerateRead, rollback } = playback.getView();
  const socialApps = getSocialApps(game.social);
  const socialApp = screen.screen === "social" ? socialApps.find(({ id }) => id === screen.appId) : undefined;
  const socialScreen = screen.screen === "social" ? screen : undefined;
  const postId = socialScreen?.destination?.page === "post" ? socialScreen.destination.id : undefined;
  const openedPost = socialApp && postId ? playback.getSocialPost(socialApp.id, postId) : undefined;
  const displayedPostId = openedPost?.postId;
  const activeChatId = screen.screen === "chat" ? screen.chatId : null;
  const requiredAction = actionWait?.status === "required" && actionWait.chatId === activeChatId ? actionWait : undefined;
  const subscriptionTarget = requiredAction?.action.type === "subscribe_social_profile" ? requiredAction.destination : undefined;
  const subscriptionHandle = subscriptionTarget?.kind === "profile"
    ? playback.getSocialView(subscriptionTarget.appId).catalog.find(({ id }) => id === subscriptionTarget.profileId)?.handle
    : undefined;
  const notificationKey = socialNotification?.key;
  const chat = availableChats.find(({ id }) => id === activeChatId);
  const chatWallpaper = chat ? playback.getChatWallpaper(chat.id) : undefined;
  const chatSettingsOpen = chatSettings !== undefined && chat?.id === chatSettings;
  function chatAvatar(chat: { member_ids: readonly string[] }) {
    const playerId = game.manifest.player_character_id;
    if (chat.member_ids.length !== 2 || !chat.member_ids.includes(playerId)) return;
    return resolveCharacterAvatar(chat.member_ids.find(id => id !== playerId)!);
  }

  const command = getNextStoryCommand(game, story);
  const next = command?.type === "message" && getMessageConditionResult(command, story) !== true ? undefined : command;
  const choice = getPendingChoice(game, story);
  const messages = chat ? playback.getChatHistory(chat.id) : [];
  // messageIndex refers to the full story, before filtering by chat.
  const results = new Map(chat ? playback.getPollResults(chat.id).map(result =>
    [story.messages[result.messageIndex].message_id, result] as const) : []);
  const chatRegion = useChatScroll(playback, chat?.id, messages, Boolean(viewer || meta || chatSettingsOpen), rollback.resumeToken);
  useMessageEntrance(chatRegion, playback, chat?.id, messages, rollback.resumeToken, accelerateRead);
  const time = getStoryTime(story);
  const reason = route.status === "blocked" ? route.reason : rejection;
  const error = reason === "CHAT_LOCKED" ? t("Сюжет остановлен. Нужная переписка ещё недоступна.")
    : reason === "MESSAGE_NOT_DELIVERED" ? t("Сюжет остановлен. Нужное сообщение не доставлено в эту переписку.")
    : reason === "MESSAGE_DELETED" ? t("Сюжет остановлен. Сообщение уже удалено.")
    : reason === "INVALID_MESSAGE_EVENT" ? t("Сюжет остановлен. Недопустимое действие с сообщением.")
    : reason === "ACTION_WAIT_TARGET_UNAVAILABLE" ? t("Сюжет остановлен. Цель обязательного действия недоступна.")
    : reason === "INVALID_LOCAL_STORY_CONDITION" || reason === "INVALID_VARIABLE_CONDITION" ? t("Сюжет остановлен. Не удалось проверить условие сценария.")
    : reason === "INVALID_STORY_TRANSFER" ? t("Сюжет остановлен. Недопустимый переход между эпизодами.")
    : reason === "VARIABLE_OVERFLOW" ? t("Сюжет остановлен. Превышен допустимый диапазон значения переменной.")
    : reason === "INVALID_VARIABLE_EFFECT" ? t("Сюжет остановлен. Не удалось изменить переменную.")
    : reason === "TIME_OVERFLOW" ? t("Сюжет остановлен. Превышен допустимый диапазон сюжетного времени.")
    : reason ? t("Сюжет остановлен. Не удалось выполнить сценарный шаг.")
    : null;

  useLayoutEffect(() => () => { playback.activate({ screen: "blocked" }); }, [playback]);

  useLayoutEffect(() => {
    function syncPlayback() {
      // openMetaViewer already paused playback. Activating any screen revokes its token.
      if (metaToken && !close && playback.readMetaViewer(metaToken)) return;
      const blocked = document.hidden || rejection || viewer || close || needsName || chatSettingsOpen;
      const applied = playback.activate(blocked ? { screen: "blocked" }
        : socialScreen ? { screen: "social", appId: socialScreen.appId, postId: displayedPostId } : screen);
      const { socialContextToken, contactContextToken, chatContextToken, poll } = playback.getView();
      // Activation can restore a pending poll without changing the saved story.
      setPollToken(poll?.contextToken);
      setChatToken(chatContextToken);
      setContactToken(contactContextToken);
      setSocialToken(socialContextToken);
      if (applied && !blocked && socialScreen && displayedPostId &&
          !playback.getStory().social.viewedPostIds.includes(displayedPostId)) {
        if (socialContextToken) playback.confirmSocialPostView({
          appId: socialScreen.appId, postId: displayedPostId, contextToken: socialContextToken,
        });
      }
    }
    syncPlayback();
    document.addEventListener("visibilitychange", syncPlayback);
    return () => document.removeEventListener("visibilitychange", syncPlayback);
  }, [close, displayedPostId, playback, rejection, screen, socialScreen, viewer, metaToken, needsName, chatSettingsOpen]);

  useEffect(() => {
    if (notificationKey === undefined) return;
    const timeout = window.setTimeout(() => playback.dismissSocialNotification(notificationKey), 6000);
    return () => window.clearTimeout(timeout);
  }, [notificationKey, playback]);

  function navigate(target: Screen) {
    gesture.current = null;
    setViewer(undefined);
    setChatSettings(undefined);
    setScreen(target);
  }

  function openViewer(resource: GameMediaResource | undefined, caption?: string) {
    gesture.current = null;
    if (resource) setViewer({ session: playback, key: ++viewerSequence.current, resource, caption });
  }

  function beginGesture(event: PointerEvent<HTMLElement>) {
    gesture.current = null;
    const region = event.currentTarget;
    const contentRight = region.getBoundingClientRect().left + region.clientWidth;
    if ((event.target instanceof Element && event.target.closest("button, .game-avatar")) || !event.isPrimary || event.button !== 0 || event.clientX >= contentRight ||
        error || rollback.paused || story.status !== "ready" || (!isMessageEvent(next) && next?.type !== "message") ||
        next.chat_id !== activeChatId || next.sender_id === game.manifest.player_character_id) return;
    const token = playback.getView().chatContextToken;
    if (!token) return;
    gesture.current = { token, cursor: story.cursor, x: event.clientX, y: event.clientY, scrollTop: region.scrollTop };
  }

  function trackGesture(event: PointerEvent<HTMLElement>) {
    const start = gesture.current;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) gesture.current = null;
  }

  function accelerate(event: MouseEvent<HTMLElement>) {
    const start = gesture.current;
    gesture.current = null;
    if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5 ||
        start.scrollTop !== event.currentTarget.scrollTop || window.getSelection()?.isCollapsed === false) return;
    if (playback.getView().chatContextToken === start.token) playback.accelerate(start.cursor, start.token);
  }

  function clearGesture() {
    gesture.current = null;
  }

  function rewind(kind: "step" | "choice") {
    if (!chatContextToken || saveBusy || viewer || meta || close) return;
    clearGesture();
    const target = kind === "step" ? playback.rewindStep(chatContextToken) : playback.rewindChoice(chatContextToken);
    if (target) {
      setMetaToken(undefined);
      navigate(target);
    }
  }

  const rollbackControlsBlocked = !chatContextToken || saveBusy || Boolean(viewer || meta || close);
  const rollbackPause = rollback.paused && (
    <footer className="game-rollback-pause" aria-label={t("Пауза после отката")}>
      <span role="status">{rollback.canResume ? t("История на паузе после отката.") : t("Для продолжения откройте нужную переписку.")}</span>
      <button type="button" disabled={!rollback.canResume || !rollback.resumeToken || saveBusy || Boolean(viewer || meta || close)}
        aria-label={t("Продолжить историю после отката")} onClick={() => {
          clearGesture();
          if (rollback.resumeToken) playback.resumeRollback(rollback.resumeToken);
        }}>{"" + t("Продолжить") + ""}</button>
    </footer>
  );

  return (
    <main className="phone game-phone" data-screen={screen.screen} data-theme={theme} data-font-size={fontSize}
      onPointerDownCapture={(event) => {
        // WebKit can carry :focus-visible through the dialog's focus transfers after a pointer click.
        event.currentTarget.dataset.pointerFocus = "";
      }}
      onKeyDownCapture={(event) => {
        if (["Tab", "Enter", " ", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
          delete event.currentTarget.dataset.pointerFocus;
        }
      }}>
      {screen.screen === "home" && homeWallpaper && <WallpaperLayer key={homeWallpaper.id} resource={homeWallpaper} blur={blur} />}
      <div className="game-clock"><time>{time.hhmm}</time><span>{"" + t("День") + " "}{time.day}</span></div>
      <div className="game-app">
        {screen.screen !== "home" && (
          <header className={chat ? "game-chat-header" : undefined}>
            {chat && (
              <button type="button" className="game-chat-back" aria-label={t("К списку переписок")}
                onClick={() => navigate({ screen: "messenger" })}>
                <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m14 6-6 6 6 6" />
                </svg>
              </button>
            )}
            <h1 className={chat ? "game-avatar-label" : undefined}>
              {chat && <Avatar image={chatAvatar(chat)} />}
              {chat ? <span className="game-chat-title">{formatText(chat.title,"chat",chat.id,"title")}</span> : (socialApp ? formatText(socialApp.display_name,"app",socialApp.id,"display_name") : undefined) ?? (screen.screen === "settings" ? t("Настройки")
                : screen.screen === "messenger" ? t("Сообщения")
                : screen.screen === "contacts" ? t("Контакты")
                : screen.screen === "gallery" ? t("Галерея") : undefined)}
            </h1>
            {chat && (
              <div className="game-chat-controls" role="group" aria-label={t("Управление перепиской")}>
                <button type="button" className="game-rollback-control" aria-label={t("Шаг назад")} title={t("Шаг назад")}
                  disabled={rollbackControlsBlocked || !rollback.canStep} onClick={() => rewind("step")}>
                  <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m10 5-6 6 6 6M4 11h10a5 5 0 0 1 5 5v3" />
                  </svg>
                </button>
                <button type="button" className="game-rollback-control" aria-label={t("К предыдущему выбору")} title={t("К предыдущему выбору")}
                  disabled={rollbackControlsBlocked || !rollback.canChoice} onClick={() => rewind("choice")}>
                  <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m10 6-6 6 6 6m6-12-6 6 6 6M20 5v14" />
                  </svg>
                </button>
                {Object.prototype.hasOwnProperty.call(settings.chatWallpaperIds ?? {}, chat.id) && <button type="button" className="game-chat-wallpaper-settings" title={t("Настройки переписки")} aria-label={t("Настройки переписки")} onClick={() => setChatSettings(chat.id)}>
                  <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="8" cy="6" r="2" fill="var(--color-surface)"/><circle cx="15" cy="12" r="2" fill="var(--color-surface)"/><circle cx="10" cy="18" r="2" fill="var(--color-surface)"/></svg>
                </button>}
                <button type="button" className="game-read-acceleration" aria-label={t("Ускорить прочитанное")}
                  title={t("Ускорить прочитанное")} aria-pressed={accelerateRead}
                  disabled={!canAccelerateRead || Boolean(error)}
                  onClick={() => playback.toggleReadAcceleration(chat.id)}>
                  <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m6 6 6 6-6 6m7-12 6 6-6 6" />
                  </svg>
                </button>
              </div>
            )}
          </header>
        )}
        {socialNotification && (
          <aside className="game-social-banner" aria-label={t("Уведомление соцсети")}>
            <button type="button" disabled={saveBusy || Boolean(close)} onClick={() => {
              const target = playback.activateSocialNotification(socialNotification.key);
              if (target) navigate(openSocialTarget({ kind: "post", ...target }, socialScreen));
            }}>
              <strong>{formatText(socialApps.find(app=>app.id===socialNotification.appId)?.display_name ?? socialNotification.title,"app",socialNotification.appId,"display_name") + " · @" + (game.social?.profiles.find(profile=>profile.id===socialNotification.profileId)?.handle ?? "")}</strong>
              <span>{"" + t("Новая публикация") + ""}</span>
            </button>
            <button type="button" aria-label={t("Закрыть уведомление")}
              onClick={() => playback.dismissSocialNotification(socialNotification.key)}>×</button>
          </aside>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        {autosave.status === "error" && (
          <div className="error" role="alert">
            <p>{"" + t("Есть несохранённые изменения.") + " "}{String(autosave.error)}</p>
            <button disabled={Boolean(close) || saveBusy}
              onClick={() => { void playback.retryAutosave().catch(() => undefined); }}>{"" + t("Повторить запись") + ""}</button>
          </div>
        )}
        {screen.screen === "home" && (
          <nav className="home game-home" aria-label={t("Приложения")}>
            <AppTile icon="messenger" label={t("Сообщения")} open={() => navigate({ screen: "messenger" })} />
            <AppTile icon="gallery" label={t("Галерея")} open={() => navigate({ screen: "gallery" })} />
            <ContactsIcon configured={game.contacts !== undefined} open={() => navigate({ screen: "contacts" })} />
            <AppTile icon="settings" label={t("Настройки")} open={() => navigate({ screen: "settings" })} />
            {socialApps.map(({ id, display_name }, index) => (
              <AppTile key={id} icon={index === 0 ? "social" : "socialAlt"} label={formatText(display_name,"app",id,"display_name")}
                unread={hasUnreadSocialPosts(game.social, story.social, id)}
                open={() => navigate({ screen: "social", appId: id })} />
            ))}
          </nav>
        )}
        {screen.screen === "contacts" && (
          <ContactList contacts={playback.getContactView().contacts} open={(contactId, linkId) => {
            if (!contactToken) return;
            const target = playback.getContactDestination({ contactId, linkId, contextToken: contactToken });
            if (target?.type === "chat") navigate({ screen: "chat", chatId: target.chatId });
            if (target?.type === "social_profile") navigate(openSocialTarget({
              kind: "profile", appId: target.appId, profileId: target.profileId,
            }));
          }} />
        )}
        {screen.screen === "messenger" && (
          <section className="home game-chat-list" aria-label={t("Список переписок")}>
            {availableChats.length === 0 && <p>{"" + t("Пока нет доступных переписок") + ""}</p>}
            {availableChats.map(entry => {
              const { id, title } = entry;
              const history = playback.getChatHistory(id);
              const latest = history[history.length - 1];
              const kind = latest?.media_id === undefined ? undefined :
                game.media?.find(({ id }) => id === latest.media_id)?.kind;
              const label = latest?.pollOptionId !== undefined ? t("Голосование") : latest?.forwarded ? t("Пересланные сообщения") : kind === undefined ? undefined : mediaLabel({ kind }, t);
              const preview = [label, latest?.text === undefined ? undefined : latest.deleted ? t("Сообщение удалено") : formatText(latest.text)].filter(Boolean).join(" · ");
              const sent = latest && formatStoryMinutes(latest.sentAtMinutes);
              return (
                <button type="button" key={id} onClick={() => navigate({ screen: "chat", chatId: id })}>
                  <Avatar image={chatAvatar(entry)} />
                  <span className="game-chat-summary">
                    <span className="game-chat-heading">
                      <strong className="game-chat-title">{formatText(title,"chat",id,"title")}</strong>
                      {sent && <time dateTime={sent.hhmm}>{sent.hhmm}</time>}
                    </span>
                    {preview && <span className="game-chat-preview">{preview}</span>}
                    {route.status === "chat" && route.chat.id === id && <small>{"" + t("Продолжить историю") + ""}</small>}
                  </span>
                </button>
              );
            })}
          </section>
        )}
        {screen.screen === "messenger" && rollbackPause}
        {screen.screen === "gallery" && (
          <Gallery slots={playback.getGallery()} blur={blur} decodeError={decodeError}
            open={(key) => openViewer(playback.getGalleryResource(key))} />
        )}
        {socialApp && socialScreen && (
          <GameSocial key={socialApp.id} appId={socialApp.id} session={playback} resolveAvatar={media.resolveSocialAvatar}
            destination={socialScreen.destination} openedPost={openedPost} contextToken={socialToken}
            navigate={(destination) => navigate({ ...socialScreen, destination })}
            renderAttachment={(postId, mediaId) => {
              const resource = playback.getSocialAttachment(socialApp.id, postId, mediaId);
              return resource && (
                <button className="game-media-button" aria-label={t("Открыть: {0}", mediaLabel(resource, t))}
                  onClick={() => openViewer(playback.getSocialAttachment(socialApp.id, postId, mediaId))}>
                  <MediaImage resource={resource} blur={blur} decodeError={decodeError} />
                </button>
              );
            }} />
        )}
        {screen.screen === "settings" && (
          <section className="home game-settings" aria-label={t("Параметры игры")}>
            <label className="game-settings-row">{t("Язык")}<select aria-label={t("Язык")} value={language} disabled={saveBusy} onChange={event => playback.setSettings({...settings, language:event.target.value})}>{[...new Set(["ru","en",game.manifest.base_language ?? "ru",...(game.manifest.translations ?? []).map(item=>item.language),language])].map(code=><option key={code} value={code}>{code === "ru" ? "Русский" : code === "en" ? "English" : code}</option>)}</select></label>
            <fieldset className="game-settings-group" disabled={saveBusy}>
              <legend>{"" + t("Воспроизведение") + ""}</legend>
              <div className="game-settings-panel">
                <fieldset className="game-settings-speed">
                  <legend>{"" + t("Скорость сообщений") + ""}</legend>
                  <div className="game-settings-rates">
                    {([0.5, 1, 2] as const).map((value) => (
                      <label key={value}>
                        <input type="radio" name="message-speed" checked={speed === value}
                          onChange={() => playback.setSettings({ ...settings, speed: value })} />
                        {value.toLocaleString(language)}×
                      </label>
                    ))}
                  </div>
                </fieldset>
                <label className="game-settings-row">{"" + t("Автоотправка единственного ответа") + ""}<input type="checkbox" checked={autoReplies}
                    onChange={(event) => playback.setSettings({ ...settings, autoReplies: event.target.checked })} />
                </label>
              </div>
            </fieldset>
            <fieldset className="game-settings-group" disabled={saveBusy}>
              <legend>{"" + t("Отображение") + ""}</legend>
              <div className="game-settings-panel">
                <label className="game-settings-row">{t("Тема")}<select aria-label={t("Тема")} value={theme} onChange={event => playback.setSettings({...settings, theme: event.target.value as PhoneTheme})}>
                  <option value="light">{t("Светлая")}</option><option value="dark">{t("Тёмная")}</option><option value="compact">{t("Компактная")}</option>
                </select></label>
                <label className="game-settings-row">{t("Размер текста")}<select aria-label={t("Размер текста")} value={fontSize} onChange={event => playback.setSettings({...settings, fontSize: event.target.value as GameFontSize})}>
                  <option value="standard">{t("Стандартный")}</option><option value="large">{t("Увеличенный")}</option>
                </select></label>
                <label className="game-settings-row">{"" + t("Размытие взрослого содержимого") + ""}<input type="checkbox" checked={blur}
                    onChange={(event) => playback.setSettings({ ...settings, blur: event.target.checked })} />
                </label>
                <button type="button" disabled={settings.homeWallpaperId === undefined} onClick={() => playback.setHomeWallpaper()}>{t("Сбросить обои главного экрана")}</button>
                <label className="game-settings-row">{"" + t("Показывать последствия выбора") + ""}<input type="checkbox" checked={showChoiceConsequences}
                    onChange={(event) => playback.setSettings({ ...settings, showChoiceConsequences: event.target.checked })} />
                </label>
              </div>
            </fieldset>
            <GameSaves session={playback} startPoints={listStoryStartPoints(game).map(point=>({...point,title:formatText(point.title,"start",point.id,"title")}))} busy={saveBusy} setBusy={setSaveBusy} goHome={() => navigate({ screen: "home" })} />
          </section>
        )}
        {chat && (
          <>
            <div className="game-chat-wallpaper-shell" data-wallpaper={chatWallpaper ? "" : undefined}>
            {chatWallpaper && <WallpaperLayer key={"wallpaper:" + chatWallpaper.id} resource={chatWallpaper} blur={blur} />}
            <section key={chat.id} ref={chatRegion} className="messages game-chat-history" aria-label={t("Переписка")}
              onPointerDown={beginGesture} onPointerMove={trackGesture} onPointerCancel={clearGesture}
              onScroll={clearGesture} onWheel={clearGesture} onClick={accelerate}>
              <ol>
                {messages.map((message, index) => {
                  const result = results.get(message.message_id);
                  const sent = formatStoryMinutes(message.sentAtMinutes);
                  const previous = messages[index - 1];
                  const dayChanged = !previous || sent.day !== formatStoryMinutes(previous.sentAtMinutes).day;
                  const pause = formatChatPause(previous?.sentAtMinutes, message.sentAtMinutes, language);
                  const outgoing = message.sender_id === game.manifest.player_character_id;
                  const resource = message.media_id === undefined ? undefined :
                    playback.getMessageAttachment(chat.id, message.message_id);
                  return (
                    <Fragment key={message.message_id}>
                      {dayChanged && <li className="game-day">{formatStoryDay(game.manifest.start_date, sent.day, language)}</li>}
                      {pause && <li className="game-pause">{"" + t("Прошло") + " "}{pause}</li>}
                      <li data-chat-message="" className={outgoing ? "message--outgoing" : undefined}>
                        {(message.deleted || !outgoing || chat.member_ids.length > 2) && (
                          <p className="message-sender game-avatar-label">
                            <Avatar image={resolveCharacterAvatar(message.sender_id)} />
                            {playback.getCharacterDisplayName(message.sender_id)}
                          </p>
                        )}
                        {resource && (
                          <button className="game-media-button" aria-label={t("Открыть: {0}", mediaLabel(resource, t))}
                            onClick={(event) => {
                              event.stopPropagation();
                              openViewer(playback.getMessageAttachment(chat.id, message.message_id), message.text === undefined ? undefined : formatText(message.text));
                            }}>
                            <MediaImage resource={resource} blur={blur} decodeError={decodeError} />
                          </button>
                        )}
                        {result ? <PollResult result={result} formatText={formatText} /> : <MessageBody message={message} formatText={formatText} characterName={playback.getCharacterDisplayName} reveal={() => {
                          gesture.current = null;
                          const { chatContextToken } = playback.getView();
                          if (chatContextToken) setMetaToken(playback.openMetaViewer({
                            chatId: chat.id, messageId: message.message_id, contextToken: chatContextToken,
                          }));
                        }} />}
                        <time className="message-time" dateTime={sent.hhmm}>{sent.hhmm}</time>
                      </li>
                    </Fragment>
                  );
                })}
              </ol>
            </section>
            </div>
            {rollbackPause}
            {!error && !rollback.paused && requiredAction && (
              <footer className="game-replies" aria-label={t("Обязательное действие")}>
                <button onClick={() => {
                  const contextToken = playback.getView().actionWait?.contextToken;
                  if (!contextToken) return;
                  const target = playback.getActionWaitDestination({ cursor: requiredAction.cursor, contextToken });
                  if (target) navigate(openSocialTarget(target));
                }}>
                  {requiredAction.action.type === "subscribe_social_profile"
                    ? t("Подписаться{0}", subscriptionHandle ? t(" на @{0}", subscriptionHandle) : "") : t("Открыть публикацию")}
                </button>
              </footer>
            )}
            {!error && !rollback.paused && poll && poll.chat_id === activeChatId && (
              <PollPrompt poll={poll} avatar={resolveCharacterAvatar(poll.sender_id)} hints={showChoiceConsequences} vote={playback.selectPollOption}
                sender={playback.getCharacterDisplayName(poll.sender_id)!} formatText={formatText} />
            )}
            {!error && !rollback.paused && choice && choice.chat_id === activeChatId && chatContextToken &&
              !choiceSeriesContinuation && !acceleratedChoice && (
              <footer className="game-replies game-story-replies" aria-label={t("Варианты ответа")}>
                {choice.options.map((option) => (
                  <button key={option.id} onClick={() => playback.selectChoice(choice.cursor, option.id, chatContextToken)}>
                    {formatText(option.text,"message",option.message_id,"text")}
                    {showChoiceConsequences && option.consequence_hint && (
                      <small className="game-reply-hint">{formatText(option.consequence_hint,"message",option.message_id,"consequence_hint")}</small>
                    )}
                  </button>
                ))}
              </footer>
            )}
            {!error && !rollback.paused && chatContextToken && story.status === "ready" && next?.type === "message" && next.chat_id === activeChatId &&
              next.sender_id === game.manifest.player_character_id && (
              <footer className="game-replies game-story-replies">
                <button onClick={() => playback.send(story.cursor, chatContextToken)}>{next.text === undefined ? t("Отправить вложение") : formatText(next.text,"message",next.message_id,"text")}</button>
              </footer>
            )}
            {!error && route.status === "chat" && route.chat.id !== chat.id && (
              <footer className="game-replies">
                <button onClick={() => navigate({ screen: "chat", chatId: route.chat.id })}>{"" + t("Продолжить в чате «{0}»", formatText(route.chat.title,"chat",route.chat.id,"title")) + ""}
                </button>
              </footer>
            )}
            {story.status === "story-completed" && (
              <footer><p className="episode-end" role="status">{"" + t("История завершена") + ""}</p></footer>
            )}
          </>
        )}
      </div>
      <div className="game-system-bar">
        {screen.screen !== "home" && (
          <button type="button" className="game-home-button" aria-label={t("Домой")} disabled={saveBusy}
            onClick={() => navigate({ screen: "home" })} />
        )}
      </div>
      {meta && metaToken && <MediaViewer meta={meta.text === undefined ? meta : { ...meta, text: formatText(meta.text) }} formatText={formatText} blur={blur} decodeError={decodeError} close={() => {
        playback.closeMetaViewer(metaToken);
        setMetaToken(undefined);
      }} />}
      {chatSettingsOpen && chat && <GameDialog title={t("Настройки переписки")} cancel={() => setChatSettings(undefined)}>
        <button type="button" onClick={() => { if (playback.setChatWallpaper(chat.id)) setChatSettings(undefined); }}>{t("Сбросить фон переписки")}</button>
        <button type="button" onClick={() => setChatSettings(undefined)}>{t("Закрыть")}</button>
      </GameDialog>}
      {viewer && <MediaViewer key={viewer.key} resource={viewer.resource} caption={viewer.caption}
        setHomeWallpaper={playback.getWallpaperResource(viewer.resource.id) ? () => {
          if (playback.setHomeWallpaper(viewer.resource.id)) setViewer(undefined);
        } : undefined}
        wallpaperChats={availableChats.map(chat => ({ id: chat.id, title: formatText(chat.title,"chat",chat.id,"title") }))}
        setChatWallpaper={playback.getWallpaperResource(viewer.resource.id) ? chatId => {
          if (playback.setChatWallpaper(chatId, viewer.resource.id)) setViewer(undefined);
        } : undefined}
        blur={blur} decodeError={decodeError} close={() => setViewer(undefined)} />}
      {needsName && !close && <InitialPlayerName session={playback} />}
      {close && (
        <GameDialog title={t("Закрытие игры")} cancel={close.status === "error" ? close.cancel : undefined}>
          {close.status === "pending" ? <p role="status">{"" + t("Ожидание записи сохранений…") + ""}</p> : (
            <>
              <p role="alert">{"" + t("Не удалось закрыть игру.") + " "}{String(close.error)}</p>
              <button autoFocus onClick={close.cancel}>{"" + t("Отменить закрытие") + ""}</button>
              {" "}
              <button onClick={close.retry}>{"" + t("Повторить закрытие") + ""}</button>
            </>
          )}
        </GameDialog>
      )}
    </main>
  );
}
