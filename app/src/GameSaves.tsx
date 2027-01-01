import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { PersistentSession, SlotEntry } from "./persistent-session.ts";
import { formatStoryMinutes } from "./story-execution.ts";
import type { listStoryStartPoints } from "./story-start.ts";

const slotIds = ["slot-1", "slot-2", "slot-3"];
type Action = { kind: "new" } | { kind: "start"; pointId: string; title: string } | { kind: "save" | "overwrite" | "load"; slotId: string };

export function GameDialog({ title, children, cancel }: {
  title: string;
  children: ReactNode;
  cancel?: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog className="game-dialog" ref={ref} aria-label={title} onCancel={(event) => {
      event.preventDefault();
      cancel?.();
    }}>
      <h2>{title}</h2>
      {children}
    </dialog>
  );
}

export function GameSaves({ session, goHome, busy, setBusy, startPoints }: {
  session: PersistentSession;
  goHome: () => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  startPoints: ReturnType<typeof listStoryStartPoints>;
}) {
  const [slots, setSlots] = useState<SlotEntry[]>();
  const [confirmation, setConfirmation] = useState<Action>();
  const [error, setError] = useState<string>();
  const [chosenPoint, setChosenPoint] = useState("");
  const point = startPoints.find(({ id }) => id === chosenPoint);
  const running = useRef(false);

  function readSlots() {
    return Promise.all(slotIds.map((id) => session.inspectSlot(id)));
  }

  useLayoutEffect(() => {
    let active = true;
    void readSlots().then((entries) => { if (active) setSlots(entries); });
    return () => { active = false; };
  }, [session]);

  async function perform(action: Action) {
    if (running.current) return;
    running.current = true;
    setConfirmation(undefined);
    setBusy(true);
    setError(undefined);
    try {
      if (action.kind === "new" || action.kind === "start") {
        await session.startNewStory(action.kind === "start" ? action.pointId : undefined);
        goHome();
      } else if (action.kind === "load") {
        await session.loadSlot(action.slotId);
        goHome();
      } else {
        await session.saveSlot(action.slotId, { overwrite: action.kind === "overwrite" });
      }
    } catch (reason) {
      setError(`Не удалось выполнить операцию. ${String(reason)}`);
    } finally {
      if (action.kind === "save" || action.kind === "overwrite") setSlots(await readSlots());
      running.current = false;
      setBusy(false);
    }
  }

  const prompt = confirmation?.kind === "start"
    ? `Начать с точки «${confirmation.title}»? Текущее автосохранение будет заменено. Ручные слоты, настройки и открытая галерея сохранятся.`
    : confirmation?.kind === "new" ? "Текущее автосохранение будет заменено. Ручные слоты, настройки и открытая галерея сохранятся."
    : confirmation?.kind === "load"
      ? "Снимок из слота заменит текущее прохождение. Настройки и открытая галерея сохранятся."
      : "Текущий прогресс заменит снимок в этом слоте.";

  return (
    <section className="game-saves" aria-label="Сохранения">
      <h2>Сохранения</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {busy && <p role="status">Обработка сохранения…</p>}
      {!slots && <p role="status">Чтение слотов…</p>}
      {slots?.map((slot, index) => {
        const label = `Слот ${index + 1}`;
        const time = slot.status === "saved" ? formatStoryMinutes(slot.storyMinutes) : undefined;
        return (
          <section className="game-save-slot" key={slot.slotId} aria-label={label} data-state={slot.status}>
            <div className="game-save-slot-heading">
              <h3>{label}</h3>
              {slot.status !== "error" && <span>{slot.status === "empty" ? "Пусто" : "Сохранено"}</span>}
            </div>
            {slot.status === "error" ? <p role="alert">Слот недоступен. {String(slot.error)}</p> : (
              <>
                {slot.status === "saved" && <div className="game-save-slot-details">
                  <p>День {time?.day} · {time?.hhmm}</p>
                  <p>{slot.chapterId} / {slot.episodeId}</p>
                  <time dateTime={slot.savedAt}>{new Date(slot.savedAt).toLocaleString("ru-RU")}</time>
                </div>}
                <div className="game-save-actions">
                  <button type="button" disabled={busy} aria-label={`Сохранить в слот ${index + 1}`} onClick={() => {
                    if (slot.status === "saved") setConfirmation({ kind: "overwrite", slotId: slot.slotId });
                    else void perform({ kind: "save", slotId: slot.slotId });
                  }}>Сохранить</button>
                  <button type="button" disabled={busy || slot.status === "empty"} aria-label={`Загрузить слот ${index + 1}`}
                    onClick={() => setConfirmation({ kind: "load", slotId: slot.slotId })}>Загрузить</button>
                </div>
              </>
            )}
          </section>
        );
      })}
      <div className="game-save-new">
        <button type="button" disabled={busy} onClick={() => setConfirmation({ kind: "new" })}>Новая игра</button>
      </div>
      {startPoints.length > 0 && (
        <fieldset className="game-start-points" disabled={busy}>
          <label htmlFor="story-start-point">Точка старта</label>
          <select id="story-start-point" value={chosenPoint} onChange={(event) => setChosenPoint(event.target.value)}>
            <option value="">Выберите точку</option>
            {startPoints.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
          </select>
          <button type="button" disabled={busy || !point} onClick={() => {
            if (point) setConfirmation({ kind: "start", pointId: point.id, title: point.title });
          }}>Начать с точки</button>
        </fieldset>
      )}
      {confirmation && (
        <GameDialog title="Подтверждение" cancel={() => setConfirmation(undefined)}>
          <p>{prompt}</p>
          <div className="game-save-actions">
            <button type="button" autoFocus onClick={() => setConfirmation(undefined)}>Отмена</button>
            <button type="button" onClick={() => { void perform(confirmation); }}>Подтвердить</button>
          </div>
        </GameDialog>
      )}
    </section>
  );
}
