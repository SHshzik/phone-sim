import { useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import { createPhonePlayback } from "./phone-playback.ts";
import { createInitialStoryState, getNextStoryCommand, getPendingChoice, type StoryCursorV1 } from "./story-execution.ts";
import "./App.css";

type Screen = "home" | "chat" | "settings";
type ChatGesture = { cursor: StoryCursorV1; x: number; y: number; scrollTop: number };

export function GamePhone({ game }: { game: ValidatedGamePackageV1 }) {
  const [story, setStory] = useState(() => createInitialStoryState(game));
  const currentStory = useRef(story);
  const [screen, setScreen] = useState<Screen>("home");
  const [speed, setSpeed] = useState(1);
  const [autoReplies, setAutoReplies] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const gesture = useRef<ChatGesture | null>(null);
  const [playback] = useState(() => createPhonePlayback(game, {
    now: () => performance.now(),
    schedule(delay, callback) {
      const handle = window.setTimeout(callback, delay);
      return () => window.clearTimeout(handle);
    },
    readStory: () => currentStory.current,
    commitStory(next) {
      currentStory.current = next;
      setStory(next);
    },
  }));
  const chatIds = new Set(game.chapters.flatMap(({ episodes }) =>
    episodes.flatMap(({ commands }) => commands.flatMap((command) =>
      command.type === "advance_time" ? [] : [command.chat_id]))));
  const chat = game.chats.find(({ id }) => chatIds.has(id)) ?? game.chats[0];
  // An empty story may have no chat definition. It still reaches its ending when opened.
  const activeChatId = screen === "chat" ? chat?.id ?? "" : null;
  const choice = getPendingChoice(game, story);
  const next = getNextStoryCommand(game, story);

  useLayoutEffect(() => () => playback.reset(), [playback]);

  useLayoutEffect(() => {
    function syncPlayback() {
      playback.update(document.hidden ? null : activeChatId, speed, autoReplies);
    }
    syncPlayback();
    document.addEventListener("visibilitychange", syncPlayback);
    return () => document.removeEventListener("visibilitychange", syncPlayback);
  }, [activeChatId, autoReplies, playback, speed]);

  useLayoutEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [screen, story.messages]);

  function navigate(target: Screen) {
    gesture.current = null;
    if (target !== "chat") playback.update(null, speed, autoReplies);
    setScreen(target);
  }

  function beginGesture(event: PointerEvent<HTMLElement>) {
    gesture.current = null;
    const region = event.currentTarget;
    const contentRight = region.getBoundingClientRect().left + region.clientWidth;
    if (!event.isPrimary || event.button !== 0 || event.clientX >= contentRight ||
        story.status !== "ready" || next?.type !== "message" || next.sender_id === game.manifest.player_character_id) return;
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
      <header>
        <h1>{screen === "chat" ? (chat?.title ?? "Переписка") : screen === "settings" ? "Настройки" : "Домой"}</h1>
        {screen !== "home" && <button onClick={() => navigate("home")}>Домой</button>}
      </header>
      {screen === "home" && (
        <section className="home game-home">
          {chatIds.size > 1 ? (
            <p className="error" role="alert">Этот режим поддерживает один чат на всю историю.</p>
          ) : (
            <button onClick={() => navigate("chat")}>{chat?.title ?? "Открыть переписку"}</button>
          )}
          <button onClick={() => navigate("settings")}>Настройки</button>
        </section>
      )}
      {screen === "settings" && (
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
      {screen === "chat" && (
        <>
          <section className="messages" aria-label="Переписка"
            onPointerDown={beginGesture} onPointerMove={trackGesture} onPointerCancel={clearGesture}
            onScroll={clearGesture} onWheel={clearGesture} onClick={accelerate}>
            <ol>
              {story.messages.map((message) => (
                <li key={message.message_id}
                  className={message.sender_id === game.manifest.player_character_id ? "message--outgoing" : undefined}>
                  <p className="message-sender">
                    {game.characters.find(({ id }) => id === message.sender_id)?.display_name}
                  </p>
                  <p>{message.text}</p>
                </li>
              ))}
            </ol>
            <div ref={end} />
          </section>
          {choice && (
            <footer className="game-replies" aria-label="Варианты ответа">
              {choice.options.map((option) => (
                <button key={option.id} onClick={() => playback.selectChoice(choice.cursor, option.id)}>
                  {option.text}
                </button>
              ))}
            </footer>
          )}
          {story.status === "ready" && next?.type === "message" && next.sender_id === game.manifest.player_character_id && (
            <footer className="game-replies">
              <button onClick={() => playback.send(story.cursor)}>{next.text}</button>
            </footer>
          )}
          {next?.type === "advance_time" && (
            <footer>
              <p className="error" role="alert">Команда «{next.id}» (advance_time) пока не поддерживается.</p>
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
