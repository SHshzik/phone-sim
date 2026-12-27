import { createRoot } from "react-dom/client";
import { GamePhone, type CloseState } from "./GamePhone.tsx";
import { GamePackageValidationError } from "./game-package-validation.ts";
import { openPersistentSession, type PersistentSession } from "./persistent-session.ts";
import { loadBundledGame } from "./platform/bundled-game.ts";
import { installCloseHandler } from "./platform/tauri-close.ts";
import { createTauriSaveRepository } from "./platform/tauri-saves.ts";

const root = createRoot(document.getElementById("root")!);
let bundled: Awaited<ReturnType<typeof loadBundledGame>> | undefined;
let session: PersistentSession | undefined;
let close: CloseState | undefined;
let opening: Promise<void> | undefined;
let startupError: unknown;

function render() {
  if (bundled && session) {
    root.render(<GamePhone game={bundled.game} decodeError={bundled.media.decodeError} session={session} close={close} />);
    return;
  }
  const details = startupError instanceof GamePackageValidationError
    ? startupError.errors.map(({ message }) => message)
    : [String(startupError)];
  root.render(
    <main className="phone game-phone">
      {close?.status === "pending" ? <p role="status">Закрытие игры…</p> : close?.status === "error" ? (
        <section className="home">
          <p role="alert">Не удалось закрыть игру. {String(close.error)}</p>
          <button onClick={close.retry}>Повторить закрытие</button>
          <button onClick={close.cancel}>Отменить закрытие</button>
        </section>
      ) : startupError !== undefined ? (
        <>
          <header><h1>Не удалось загрузить игру</h1></header>
          <section className="messages" role="alert">
            {details.map((detail, index) => <p key={index} className="error">{detail}</p>)}
            <button onClick={start}>Повторить загрузку</button>
          </section>
        </>
      ) : <p role="status">Загрузка игры…</p>}
    </main>,
  );
}

async function start() {
  if (opening || close) return;
  startupError = undefined;
  opening = (async () => {
    try {
      await closeHandler;
      bundled ??= await loadBundledGame();
      const result = await openPersistentSession(bundled.game, {
        repository: createTauriSaveRepository(),
        media: bundled.media,
        savedAt: () => new Date().toISOString(),
        now: () => performance.now(),
        schedule(delay, callback) {
          const handle = window.setTimeout(callback, delay);
          return () => window.clearTimeout(handle);
        },
      });
      if (result.status === "error") throw result.error;
      session = result.session;
    } catch (error) {
      startupError = error ?? "Неизвестная ошибка";
    }
  })();
  render();
  await opening;
  opening = undefined;
  render();
}

async function closeWindow(destroy: () => Promise<void>, retry = false) {
  if (close?.status === "pending") return;
  close = { status: "pending" };
  session?.activate({ screen: "blocked" });
  render();
  try {
    await opening;
    await session?.flush().catch(async (error: unknown) => {
      if (!retry || session?.getAutosaveStatus().status !== "error") throw error;
      await session.retryAutosave();
    });
    await destroy();
  } catch (error) {
    close = {
      status: "error", error,
      retry: () => { void closeWindow(destroy, true); },
      cancel: () => { close = undefined; render(); },
    };
    render();
  }
}

const closeHandler = Promise.resolve().then(() => installCloseHandler((destroy) => { void closeWindow(destroy); }));
void start();
