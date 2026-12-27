import { Fragment, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type UIEvent } from "react";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import type { createPhonePlayback } from "./phone-playback.ts";
import { createInitialStoryState, formatStoryMinutes, getNextStoryCommand, getPendingChoice, getStoryTime, type StoryCursorV1 } from "./story-execution.ts";
import "./App.css";

type Screen = { screen: "home" | "messenger" | "settings" } | { screen: "chat"; chatId: string };
type ChatGesture = { cursor: StoryCursorV1; x: number; y: number; scrollTop: number };
type PlaybackFactory = (
  options: Omit<Parameters<typeof createPhonePlayback>[1], "media">,
) => ReturnType<typeof createPhonePlayback>;

export function GamePhone({ game, createPlayback }: { game: ValidatedGamePackageV1; createPlayback: PlaybackFactory }) {
  const [story, setStory] = useState(() => createInitialStoryState(game));
  const currentStory = useRef(story);
  const [screen, setScreen] = useState<Screen>({ screen: "home" });
  const [rejection, setRejection] = useState<string>();;
  const [speed, setSpeed] = useState(1);
  const [autoReplies, setAutoReplies] = useState(false);
  const stickToEnd = useRef(true);
  const end = useRef<HTMLDivElement>(null);
  const gesture = useRef<ChatGesture | null>(null);
  const [playback] = useState(() => createPlayback({
    now: () => performance.now(),
    schedule(delay, callback) {
      const handle = window.setTimeout(callback, delay);
      return () => window.clearTimeout(handle);
    },
    reportRejection: setRejection,
    readStory: () => currentStory.current,
    commitStory(next) {
      currentStory.current = next;
      setStory(next);
    },
  }));
  const { availableChats, route } = playback.getView();
  const activeChatId = screen.screen === "chat" ? screen.chatId : null;
  const chat = availableChats.find(({ id }) => id === activeChatId);
  const next = getNextStoryCommand(game, story);
  const choice = getPendingChoice(game, story);
  const messages = chat ? playback.getChatHistory(chat.id) : [];
  const lastMessage = messages[messages.length - 1];
  const time = getStoryTime(story);
  const error = route.status === "blocked"
    ? "Сюжет остановлен. Нужная переписка ещё недоступна."
    : rejection === "TIME_OVERFLOW" ? "Сюжет остановлен. Превышен допустимый диапазон сюжетного времени."
    : rejection ? "Сюжет остановлен. Не удалось выполнить сценарный шаг."
    : null;

  useLayoutEffect(() => () => playback.reset(), [playback]);

  useLayoutEffect(() => {
    function syncPlayback() {
      playback.update(document.hidden || rejection ? { screen: "blocked" } : screen, speed, autoReplies);
    }
    syncPlayback();
    document.addEventListener("visibilitychange", syncPlayback);
    return () => document.removeEventListener("visibilitychange", syncPlayback);
  }, [autoReplies, playback, rejection, screen, speed]);

  useLayoutEffect(() => {
    if (stickToEnd.current) end.current?.scrollIntoView({ block: "end" });
  }, [activeChatId, lastMessage]);

  function navigate(target: Screen) {
    gesture.current = null;
    stickToEnd.current = true;
    setScreen(target);
  }

  function trackScroll(event: UIEvent<HTMLElement>) {
    clearGesture();
    const region = event.currentTarget;
    stickToEnd.current = region.scrollHeight - region.scrollTop - region.clientHeight <= 8;
  }

  function beginGesture(event: PointerEvent<HTMLElement>) {
    gesture.current = null;
    const region = event.currentTarget;
    const contentRight = region.getBoundingClientRect().left + region.clientWidth;
    if (!event.isPrimary || event.button !== 0 || event.clientX >= contentRight ||
        error || story.status !== "ready" || next?.type !== "message" || next.chat_id !== activeChatId ||
        next.sender_id === game.manifest.player_character_id) return;
    gesture.current = { cursor: story.cursor, x: event.clientX, y: event.clientY, scrollTop: region.scrollTop };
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
    playback.accelerate(start.cursor);
  }

  function clearGesture() {
    gesture.current = null;
  }

  return (
    <main className="phone game-phone">
      <div className="game-clock"><time>{time.hhmm}</time><span>День {time.day}</span></div>
      <header>
        <h1>{chat?.title ?? (screen.screen === "settings" ? "Настройки"
          : screen.screen === "messenger" ? "Сообщения" : "Домой")}</h1>
        {screen.screen !== "home" && <button onClick={() => navigate({ screen: "home" })}>Домой</button>}
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      {screen.screen === "home" && (
        <section className="home game-home">
          <button onClick={() => navigate({ screen: "messenger" })}><span aria-hidden="true">✉</span> Сообщения</button>
          <button onClick={() => navigate({ screen: "settings" })}><span aria-hidden="true">⚙</span> Настройки</button>
        </section>
      )}
      {screen.screen === "messenger" && (
        <section className="home game-chat-list" aria-label="Список переписок">
          {availableChats.length === 0 && <p>Пока нет доступных переписок</p>}
          {availableChats.map(({ id, title }) => {
            const history = playback.getChatHistory(id);
            const latest = history[history.length - 1];
            const preview = latest?.text ?? (latest?.media_id !== undefined ? "Вложение" : undefined);
            return (
              <button key={id} onClick={() => navigate({ screen: "chat", chatId: id })}>
                <strong>{title}</strong>
                {preview && <span className="game-chat-preview">{preview}</span>}
                {route.status === "chat" && route.chat.id === id && <small>Продолжить историю</small>}
              </button>
            );
          })}
        </section>
      )}
      {screen.screen === "settings" && (
        <section className="home game-settings" aria-label="Настройки переписки">
          <fieldset>
            <legend>Скорость сообщений</legend>
            {[0.5, 1, 2].map((value) => (
              <label key={value}>
                <input type="radio" name="message-speed" checked={speed === value} onChange={() => setSpeed(value)} />
                {value}×
              </label>
            ))}
          </fieldset>
          <label>
            <input type="checkbox" checked={autoReplies} onChange={(event) => setAutoReplies(event.target.checked)} />
            Автоответ
          </label>
        </section>
      )}
      {chat && (
        <>
          <button className="game-back" onClick={() => navigate({ screen: "messenger" })}>К списку переписок</button>
          <section key={chat.id} className="messages" aria-label="Переписка"
            onPointerDown={beginGesture} onPointerMove={trackGesture} onPointerCancel={clearGesture}
            onScroll={trackScroll} onWheel={clearGesture} onClick={accelerate}>
            <ol>
              {messages.map((message, index) => {
                const sent = formatStoryMinutes(message.sentAtMinutes);
                const previous = messages[index - 1];
                const dayChanged = !previous || sent.day !== formatStoryMinutes(previous.sentAtMinutes).day;
                const outgoing = message.sender_id === game.manifest.player_character_id;
                return (
                  <Fragment key={message.message_id}>
                    {dayChanged && <li className="game-day">День {sent.day}</li>}
                    <li className={outgoing ? "message--outgoing" : undefined}>
                      {!outgoing && chat.member_ids.length > 2 && (
                        <p className="message-sender">
                          {game.characters.find(({ id }) => id === message.sender_id)?.display_name}
                        </p>
                      )}
                      {message.media_id !== undefined && <p>Вложение</p>}
                      {message.text !== undefined && <p>{message.text}</p>}
                      <time className="message-time">{sent.hhmm}</time>
                    </li>
                  </Fragment>
                );
              })}
            </ol>
            <div ref={end} />
          </section>
          {!error && choice && choice.chat_id === activeChatId && (
            <footer className="game-replies" aria-label="Варианты ответа">
              {choice.options.map((option) => (
                <button key={option.id} onClick={() => playback.selectChoice(choice.cursor, option.id)}>
                  {option.text}
                </button>
              ))}
            </footer>
          )}
          {!error && story.status === "ready" && next?.type === "message" && next.chat_id === activeChatId &&
            next.sender_id === game.manifest.player_character_id && (
            <footer className="game-replies">
              <button onClick={() => playback.send(story.cursor)}>{next.text ?? "Отправить вложение"}</button>
            </footer>
          )}
          {!error && route.status === "chat" && route.chat.id !== chat.id && (
            <footer className="game-replies">
              <button onClick={() => navigate({ screen: "chat", chatId: route.chat.id })}>
                Продолжить в чате «{route.chat.title}»
              </button>
            </footer>
          )}
          {story.status === "story-completed" && (
            <footer><p className="episode-end" role="status">История завершена</p></footer>
          )}
        </>
      )}
    </main>
  );
}
