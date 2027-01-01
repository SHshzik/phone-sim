import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { GamePhone } from "../src/GamePhone.tsx";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";

const root = new URL("./fixtures/game-v1/", document.baseURI);
const result = document.querySelector("#result");
const check = (condition, label) => { if (!condition) throw new Error(label); result.textContent += "\n✓ " + label; };
const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
function button(label) { return [...document.querySelectorAll("button")].find(node => node.getAttribute("aria-label") === label || node.textContent.trim() === label); }
function click(target) { if (!target || target.disabled) throw new Error("Missing button"); flushSync(() => target.click()); }
async function run() {
  const block = { source: "Другой разговор", messages: [{ id: "first", author: "Незнакомый", text: "Добрый день!" }, { id: "second", author: "Мира", text: "Спасибо." }] };
  const game = await loadValidatedGamePackage({ async readText(path) {
    if (path === "chapters/chapter_01/introduction.json") return JSON.stringify({ id: "introduction", commands: [
      { id: "forward", type: "message", message_id: "forwarded", chat_id: "park_chat", sender_id: "mira", forwarded: block },
      { id: "reply", type: "choice", chat_id: "park_chat", options: [{ id: "send", message_id: "fwd_reply", text: "Вот ответ", forwarded: block }] },
    ] });
    return (await fetch(new URL(path, root))).text();
  } });
  const media = await prepareGameMedia(game, {
    find: path => ({ url: new URL(path, root).href, readBytes: async () => new Uint8Array(await (await fetch(new URL(path, root))).arrayBuffer()) }),
  });
  const saves = new Map(), timers = new Map();
  let now = 0;
  const repository = createSaveRepository({
    read: async address => saves.get(JSON.stringify(address)) ?? null,
    write: async (address, json) => { saves.set(JSON.stringify(address), json); },
    listSlots: async gameId => [...saves.keys()].map(JSON.parse).filter(x => x.gameId === gameId && x.kind === "slot").map(x => x.slotId),
    resetProgress: async (gameId, profileJson, currentJson) => {
      for (const key of [...saves.keys()]) if (JSON.parse(key).gameId === gameId) saves.delete(key);
      saves.set(JSON.stringify({ gameId, kind: "profile" }), profileJson);
      saves.set(JSON.stringify({ gameId, kind: "current" }), currentJson);
    },
  });
  const opened = await openPersistentSession(game, { media, repository, now: () => now,
    savedAt: () => "2027-01-01T00:00:00Z",
    schedule(delay, callback) { timers.set(callback, now + delay); return () => timers.delete(callback); },
  });
  if (opened.status !== "ready") throw opened.error;
  const session = opened.session;
  function tick(delta = 0) {
    now += delta;
    flushSync(() => {
      for (const [callback, due] of [...timers]) if (due <= now && timers.delete(callback)) callback();
    });
  }
  flushSync(() => createRoot(document.querySelector("#root")).render(createElement(GamePhone, { game, media, session })));
  await frames();
  click(button("Сообщения")); await frames();
  click(document.querySelector(".game-chat-list button")); await frames();
  tick(1000); await frames();
  check(document.querySelectorAll(".game-forwarded").length === 1, "Incoming forwarded block");
  check(document.querySelector(".game-forwarded").textContent.includes("НезнакомыйДобрый день!"), "Original author and text");
  click(button("Вот ответ")); await frames();
  check(document.querySelectorAll(".game-forwarded").length === 2, "Outgoing forwarded block");
  await session.flush();
  check(session.getStory().messages.length === 2, "No replayed source messages");
  result.dataset.done = "true";
}
run().catch(error => { result.textContent += "\nFAIL " + error.stack; result.dataset.done = "true"; });
