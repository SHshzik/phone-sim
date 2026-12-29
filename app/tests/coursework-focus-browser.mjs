import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { GamePhone } from "../src/GamePhone.tsx";
import { openPersistentSession } from "../src/persistent-session.ts";
import { loadBundledGame } from "../src/platform/bundled-game.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";

const { game, media } = await loadBundledGame();
const saves = new Map();
const result = await openPersistentSession(game, {
  media,
  repository: createSaveRepository({
    read: async address => saves.get(JSON.stringify(address)) ?? null,
    write: async (address, json) => { saves.set(JSON.stringify(address), json); },
    listSlots: async () => [],
  }),
  savedAt: () => new Date().toISOString(),
  now: () => performance.now(),
  schedule(delay, callback) {
    const handle = setTimeout(callback, Math.min(delay, 30));
    return () => clearTimeout(handle);
  },
});
if (result.status === "error") throw result.error;
createRoot(document.querySelector("#root")).render(createElement(GamePhone, { game, media, session: result.session }));
