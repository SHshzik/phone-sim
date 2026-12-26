import { useEffect, useRef, useSyncExternalStore } from "react";
import type { Session } from "./session";
import type { Story } from "./story";
import "./App.css";

type Props = { session: Session; story: Story; assets: Record<string, string> };

export function Phone({ session, story, assets }: Props) {
  const view = useSyncExternalStore(session.subscribe, session.snapshot);
  const end = useRef<HTMLDivElement>(null);
  const step = story.steps[view.progress.cursor];
  const canAdvance = view.screen === "chat" && !view.media && view.visible &&
    !view.busy && step?.type === "message";
  const shown = view.progress.shown;
  const finalStep = story.steps[story.steps.length - 1];
  const result = finalStep?.type === "choice"
    ? finalStep.options.find((item) => item.id === view.progress.answer)?.result
    : undefined;

  useEffect(() => {
    const update = () => session.setVisible(!document.hidden);
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [session]);

  useEffect(() => {
    if (!canAdvance || view.error) return;
    const timer = window.setTimeout(() => {
      if (!document.hidden) void session.next(view);
    }, 2200);
    return () => window.clearTimeout(timer);
  }, [session, view, canAdvance]);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [shown, result, view.screen]);

  return (
    <main className="phone">
      <header>
        <h1>{view.screen === "home" ? "Домой" : "Тестовый чат"}</h1>
        {view.screen === "chat" && <button onClick={() => session.navigate("home")}>Домой</button>}
      </header>
      {view.error && <p className="error" role="alert">{view.error}</p>}
      {view.screen === "home" ? (
        <section className="home">
          <button onClick={() => session.navigate("chat")}>Открыть тестовый чат</button>
        </section>
      ) : (
        <>
          <section className="messages" aria-label="Переписка">
            <ol>
              {story.steps.map((item) => item.type === "message" && shown.includes(item.id) && (
                <li key={item.id}>
                  <p>{item.text}</p>
                  {item.media && (
                    <button className="attachment" aria-label={`Открыть ${item.media}`}
                      onClick={() => session.showMedia(item.media ?? null)}>
                      <img src={assets[item.media]} alt={item.media === "hills.png" ? "Холмы" : "Движущийся сигнал"} />
                    </button>
                  )}
                </li>
              ))}
            </ol>
            {result && <p className="result">{result}</p>}
            {step?.type === "choice" && (
              <div className="choices" aria-label="Выберите ответ">
                {step.options.map((option) => (
                  <button key={option.id} disabled={view.busy}
                    onClick={() => void session.answer(view, option.id)}>{option.label}</button>
                ))}
              </div>
            )}
            <div ref={end} />
          </section>
          {step?.type === "message" && (
            <footer>
              <button disabled={!canAdvance} onClick={() => void session.next(view)}>
                Следующая реплика
              </button>
            </footer>
          )}
        </>
      )}
      {view.media && (
        <Media src={assets[view.media]} name={view.media} close={() => session.showMedia(null)} />
      )}
    </main>
  );
}

function Media({ src, name, close }: { src: string; name: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return (
    <dialog className="viewer" ref={dialog} aria-label="Просмотр вложения" onCancel={(event) => {
      event.preventDefault();
      close();
    }}>
      <button onClick={close}>Закрыть</button>
      <img src={src} alt={name} />
    </dialog>
  );
}
