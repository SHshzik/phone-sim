import { useEffect, useRef, useState } from "react";
import type { ValidatedGamePackageV1 } from "./game-package-validation.ts";
import {
  createInitialStoryState,
  getStartEpisode,
  stepStory,
  type StoryCursorV1,
  type StoryStateV1,
} from "./story-execution.ts";
import "./App.css";

type View = { screen: "home" | "chat"; story: StoryStateV1 };

export function GamePhone({ game }: { game: ValidatedGamePackageV1 }) {
  const [view, setView] = useState<View>(() => ({ screen: "home", story: createInitialStoryState(game) }));
  const end = useRef<HTMLDivElement>(null);
  const { screen, story } = view;
  const chatIds = new Set(getStartEpisode(game).commands.map(({ chat_id }) => chat_id));
  const chat = game.chats.find(({ id }) => chatIds.has(id)) ?? (game.chats.length === 1 ? game.chats[0] : undefined);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [screen, story.messages]);

  function navigate(screen: View["screen"]) {
    setView((current) => ({ ...current, screen }));
  }

  function advance(expectedCursor: StoryCursorV1) {
    setView((current) => {
      if (current.screen !== "chat") return current;
      const result = stepStory(game, current.story, expectedCursor);
      return result.status === "applied" ? { ...current, story: result.state } : current;
    });
  }

  return (
    <main className="phone game-phone">
      <header>
        <h1>{screen === "home" ? "Домой" : (chat?.title ?? "Переписка")}</h1>
        {screen === "chat" && <button onClick={() => navigate("home")}>Домой</button>}
      </header>
      {screen === "home" ? (
        <section className="home">
          {chatIds.size > 1 ? (
            <p className="error" role="alert">
              Стартовый эпизод содержит сообщения для нескольких чатов. Этот режим поддерживает один чат.
            </p>
          ) : (
            <button onClick={() => navigate("chat")}>{chat?.title ?? "Открыть переписку"}</button>
          )}
        </section>
      ) : (
        <>
          <section className="messages" aria-label="Переписка">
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
          <footer>
            {story.status === "ready" ? (
              <button onClick={() => advance(story.cursor)}>Далее</button>
            ) : (
              <p className="episode-end" role="status">Эпизод завершён</p>
            )}
          </footer>
        </>
      )}
    </main>
  );
}
