import { useLayoutEffect, useRef, type RefObject } from "react";

type ViewedHistory = {
  session: object; chatId: string | undefined; rollbackRevision: symbol | undefined;
  ids: readonly string[]; accelerated: boolean;
};

/** Animate only rows appended to the same visible history, without changing its layout or timing. */
export function useMessageEntrance(
  region: RefObject<HTMLElement | null>, session: object, chatId: string | undefined,
  messages: readonly { message_id: string }[], rollbackRevision: symbol | undefined, accelerated: boolean,
) {
  const previous = useRef<ViewedHistory | undefined>(undefined);
  const active = useRef(new Map<HTMLElement, Animation>());
  function cancelAll() {
    for (const animation of active.current.values()) animation.cancel();
    active.current.clear();
  }
  useLayoutEffect(() => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const changed = () => { if (preference.matches) cancelAll(); };
    preference.addEventListener("change", changed);
    return () => { preference.removeEventListener("change", changed); cancelAll(); previous.current = undefined; };
  }, []);

  useLayoutEffect(() => {
    const now = { session, chatId, rollbackRevision, ids: messages.map(row => row.message_id), accelerated };
    const before = previous.current;
    previous.current = now;
    const element = region.current;
    if (!element || !chatId || !before || before.session !== session || before.chatId !== chatId ||
        before.rollbackRevision !== rollbackRevision || !before.ids.every((id, index) => id === now.ids[index])) {
      cancelAll();
      return;
    }
    if (before.ids.length === now.ids.length || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // The final read bubble may turn acceleration off in the same commit, so use the mode before delivery.
    const duration = before.accelerated ? 80 : 144;
    const rows = element.querySelectorAll<HTMLLIElement>("li[data-chat-message]");
    for (let index = before.ids.length; index < rows.length; index++) {
      const row = rows[index];
      if (typeof row.animate !== "function") continue;
      const animation = row.animate([{ opacity: .68, transform: "translateY(-3px)" },
        { opacity: 1, transform: "translateY(0)" }], { duration, easing: "cubic-bezier(.2,.7,.25,1)" });
      active.current.set(row, animation);
      const forget = () => { if (active.current.get(row) === animation) active.current.delete(row); };
      void animation.finished.then(forget, forget);
    }
  });
}
