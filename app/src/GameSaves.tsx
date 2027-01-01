import { useUILocale } from "./ui-locale.tsx";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { PersistentSession, SlotEntry } from "./persistent-session.ts";
import { formatStoryMinutes } from "./story-execution.ts";
import type { listStoryStartPoints } from "./story-start.ts";
import { isValidPlayerName } from "./player-name.ts";

const slotIds = ["slot-1", "slot-2", "slot-3"];
type Action = { kind: "new" } | { kind: "reset" } | { kind: "start"; pointId: string; title: string } | { kind: "save" | "overwrite" | "load"; slotId: string };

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

export function PlayerNameField({ value, change, disabled = false, initialName }: {
  value: string; change: (value: string) => void; disabled?: boolean; initialName: string;
}) {
  const { t } = useUILocale();
  return <div className="game-player-name">
    <label htmlFor="player-name">{"" + t("Имя главного героя") + ""}</label>
    <input id="player-name" type="text" value={value} onChange={(event) => change(event.target.value)} disabled={disabled}
      autoComplete="off" />
    <small>{"" + t("Оставьте имя автора или введите своё (до 60 символов).") + ""}</small>
    {value !== initialName && <button type="button" disabled={disabled} onClick={() => change(initialName)}>{"" + t("Имя автора") + ""}</button>}
  </div>;
}

export function acceptsPlayerName(value: string, initialName: string): boolean {
  return value === initialName || isValidPlayerName(value.trim());
}

export function InitialPlayerName({ session }: { session: PersistentSession }) {
  const { t } = useUILocale();
  const authorName = session.defaultPlayerName();
  const [name, setName] = useState(authorName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const running = useRef(false);
  async function begin() {
    if (running.current || !acceptsPlayerName(name, authorName)) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try { await session.startNewStory(undefined, name); }
    catch (reason) { setError(t("Не удалось начать игру. {0}", String(reason))); }
    finally { running.current = false; setBusy(false); }
  }
  return <GameDialog title={t("Начало игры")}>
    <p>{"" + t("Автор разрешил выбрать имя главного героя.") + ""}</p>
    <PlayerNameField value={name} change={setName} initialName={authorName} disabled={busy} />
    {error && <p className="error" role="alert">{error}</p>}
    <button type="button" onClick={() => { void begin(); }} disabled={busy || !acceptsPlayerName(name, authorName)}>{"" + t("Начать игру") + ""}</button>
  </GameDialog>;
}

export function GameSaves({ session, goHome, busy, setBusy, startPoints }: {
  session: PersistentSession;
  goHome: () => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  startPoints: ReturnType<typeof listStoryStartPoints>;
}) {
  const { language, t } = useUILocale();
  const [slots, setSlots] = useState<SlotEntry[]>();
  const [confirmation, setConfirmation] = useState<Action>();
  const [error, setError] = useState<string>();
  const [chosenPoint, setChosenPoint] = useState("");
  const authorName = session.defaultPlayerName();
  const [name, setName] = useState(authorName);
  const chooseName = session.canChoosePlayerName() && (confirmation?.kind === "new" || confirmation?.kind === "start" || confirmation?.kind === "reset");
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
      if (action.kind === "reset") {
        await session.resetProgress(session.canChoosePlayerName() ? name : undefined);
        goHome();
      } else if (action.kind === "new" || action.kind === "start") {
        await session.startNewStory(action.kind === "start" ? action.pointId : undefined, session.canChoosePlayerName() ? name : undefined);
        goHome();
      } else if (action.kind === "load") {
        await session.loadSlot(action.slotId);
        goHome();
      } else {
        await session.saveSlot(action.slotId, { overwrite: action.kind === "overwrite" });
      }
    } catch (reason) {
      setError(t("Не удалось выполнить операцию. {0}", String(reason)));
    } finally {
      if (action.kind === "save" || action.kind === "overwrite") setSlots(await readSlots());
      running.current = false;
      setBusy(false);
    }
  }

  const prompt = confirmation?.kind === "reset"
    ? t("Это действие необратимо: текущее прохождение, открытая коллекция, отметки прочитанных сообщений и все ручные сохранения этой игры будут удалены. {0}Все настройки сохранятся. Другие игры не затрагиваются.", session.canChoosePlayerName() ? t("Имя героя можно выбрать заново. ") : "")
    : confirmation?.kind === "start"
    ? t("Начать с точки «{0}»? Текущее автосохранение будет заменено. Ручные слоты, настройки и открытая галерея сохранятся.", confirmation.title)
    : confirmation?.kind === "new" ? t("Текущее автосохранение будет заменено. Ручные слоты, настройки и открытая галерея сохранятся.")
    : confirmation?.kind === "load"
      ? t("Снимок из слота заменит текущее прохождение. Настройки и открытая галерея сохранятся.")
      : t("Текущий прогресс заменит снимок в этом слоте.");

  return (
    <section className="game-saves" aria-label={t("Сохранения")}>
      <h2>{"" + t("Сохранения") + ""}</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {busy && <p role="status">{"" + t("Обработка сохранения…") + ""}</p>}
      {!slots && <p role="status">{"" + t("Чтение слотов…") + ""}</p>}
      {slots?.map((slot, index) => {
        const label = t("Слот {0}", index + 1);
        const time = slot.status === "saved" ? formatStoryMinutes(slot.storyMinutes) : undefined;
        return (
          <section className="game-save-slot" key={slot.slotId} aria-label={label} data-state={slot.status}>
            <div className="game-save-slot-heading">
              <h3>{label}</h3>
              {slot.status !== "error" && <span>{slot.status === "empty" ? t("Пусто") : t("Сохранено")}</span>}
            </div>
            {slot.status === "error" ? <p role="alert">{"" + t("Слот недоступен.") + " "}{String(slot.error)}</p> : (
              <>
                {slot.status === "saved" && <div className="game-save-slot-details">
                  <p>{"" + t("День") + " "}{time?.day} · {time?.hhmm}</p>
                  <p>{slot.chapterId} / {slot.episodeId}</p>
                  <time dateTime={slot.savedAt}>{new Date(slot.savedAt).toLocaleString(language)}</time>
                </div>}
                <div className="game-save-actions">
                  <button type="button" disabled={busy} aria-label={t("Сохранить в слот {0}", index + 1)} onClick={() => {
                    if (slot.status === "saved") setConfirmation({ kind: "overwrite", slotId: slot.slotId });
                    else void perform({ kind: "save", slotId: slot.slotId });
                  }}>{"" + t("Сохранить") + ""}</button>
                  <button type="button" disabled={busy || slot.status === "empty"} aria-label={t("Загрузить слот {0}", index + 1)}
                    onClick={() => setConfirmation({ kind: "load", slotId: slot.slotId })}>{"" + t("Загрузить") + ""}</button>
                </div>
              </>
            )}
          </section>
        );
      })}
      <div className="game-save-new">
        <button type="button" disabled={busy} onClick={() => { setName(authorName); setConfirmation({ kind: "new" }); }}>{"" + t("Новая игра") + ""}</button>
      </div>
      {startPoints.length > 0 && (
        <fieldset className="game-start-points" disabled={busy}>
          <label htmlFor="story-start-point">{"" + t("Точка старта") + ""}</label>
          <select id="story-start-point" value={chosenPoint} onChange={(event) => setChosenPoint(event.target.value)}>
            <option value="">{"" + t("Выберите точку") + ""}</option>
            {startPoints.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
          </select>
          <button type="button" disabled={busy || !point} onClick={() => {
            if (point) { setName(authorName); setConfirmation({ kind: "start", pointId: point.id, title: point.title }); }
          }}>{"" + t("Начать с точки") + ""}</button>
        </fieldset>
      )}
      <div className="game-save-new">
        <button type="button" disabled={busy} onClick={() => { setName(authorName); setConfirmation({ kind: "reset" }); }}>{"" + t("Полный сброс прогресса") + ""}</button>
      </div>
      {confirmation && (
        <GameDialog title={confirmation.kind === "reset" ? t("Полный сброс прогресса") : t("Подтверждение")} cancel={() => setConfirmation(undefined)}>
          <p>{prompt}</p>
          {chooseName && <PlayerNameField value={name} change={setName} initialName={authorName} disabled={busy} />}
          <div className="game-save-actions">
            <button type="button" autoFocus onClick={() => setConfirmation(undefined)}>{"" + t("Отмена") + ""}</button>
            <button type="button" disabled={chooseName && !acceptsPlayerName(name, authorName)} onClick={() => { void perform(confirmation); }}>{"" + t("Подтвердить") + ""}</button>
          </div>
        </GameDialog>
      )}
    </section>
  );
}
