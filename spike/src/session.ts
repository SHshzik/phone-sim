import { advance, choose, initialProgress, restore } from "./story.ts";
import type { Story, Progress } from "./story.ts";
import type { Storage } from "./platform/storage.ts";

type View = {
  screen: "home" | "chat";
  media: string | null;
  visible: boolean;
  busy: boolean;
  error: string | null;
  progress: Progress;
};

export async function openSession(story: Story, storage: Storage) {
  const saved = await storage.read("progress");
  const unlocked = await storage.read("collection");
  if (unlocked !== undefined && (!Array.isArray(unlocked) || unlocked.some((id) => typeof id !== "string"))) {
    throw new Error("Сохранение коллекции повреждено");
  }
  const collection = new Set<string>(unlocked);
  let view: View = {
    screen: "home",
    media: null,
    visible: true,
    busy: false,
    error: null,
    progress: saved === undefined ? initialProgress(story) : restore(story, saved),
  };
  const listeners = new Set<() => void>();

  function publish(change: Partial<View>) {
    view = { ...view, ...change };
    listeners.forEach((listen) => listen());
  }

  function active(ticket: View) {
    return view === ticket && view.screen === "chat" && !view.media && view.visible && !view.busy;
  }

  async function commit(progress: Progress, media?: string) {
    if (progress === view.progress) return;
    publish({ busy: true, error: null });
    try {
      if (media && !collection.has(media)) {
        await storage.write("collection", [...collection, media]);
        collection.add(media);
      }
      await storage.write("progress", progress);
      publish({ progress, busy: false });
    } catch (error) {
      publish({ error: `Не удалось сохранить прогресс. Повторите действие. ${String(error)}`, busy: false });
    }
  }

  return {
    snapshot: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    navigate(screen: View["screen"]) { publish({ screen, media: null }); },
    showMedia(media: string | null) { publish({ media }); },
    setVisible(visible: boolean) { publish({ visible }); },
    async next(ticket: View) {
      if (!active(ticket)) return;
      const step = story.steps[view.progress.cursor];
      if (step?.type === "message") await commit(advance(story, view.progress), step.media);
    },
    async answer(ticket: View, id: string) {
      if (active(ticket)) await commit(choose(story, view.progress, id));
    },
  };
}

export type Session = Awaited<ReturnType<typeof openSession>>;
