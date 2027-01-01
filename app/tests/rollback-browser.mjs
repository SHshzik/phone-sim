import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { GamePhone } from "../src/GamePhone.tsx";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";

// Standalone browser regression fixture using the existing transfers package, real React and session.
const root = new URL("./fixtures/game-v1-transfers/", document.baseURI);
const result = document.querySelector("#result");
const check = (condition, label) => {
  if (!condition) throw new Error(label);
  result.textContent += `\n✓ ${label}`;
};
function button(label) {
  return [...document.querySelectorAll("button")].find(node =>
    node.getAttribute("aria-label") === label || node.textContent.trim() === label);
}
function click(target) {
  if (!target || target.disabled) throw new Error(`Кнопка недоступна: ${target?.getAttribute("aria-label") ?? target?.textContent ?? "missing"}`);
  flushSync(() => target.click());
}
function chat(title) {
  const node = [...document.querySelectorAll(".game-chat-list .game-chat-title")].find(n => n.textContent === title);
  click(node?.closest("button"));
}
const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

async function run() {
  const game = await loadValidatedGamePackage({ async readText(path) {
    const response = await fetch(new URL(path, root));
    if (!response.ok) throw new Error(path);
    return response.text();
  } });
  const media = await prepareGameMedia(game, {
    find: path => ({ url: new URL(path, root).href, readBytes: async () => new Uint8Array(await (await fetch(new URL(path, root))).arrayBuffer()) }),
  });
  const saves = new Map(), timers = new Map();
  let now = 0;
  const repository = createSaveRepository({
    read: async address => saves.get(JSON.stringify(address)) ?? null,
    write: async (address, json) => { saves.set(JSON.stringify(address), json); },
    listSlots: async () => [],
  });
  const opened = await openPersistentSession(game, { media, repository, now: () => now,
    savedAt: () => "2027-01-01T00:00:00Z",
    schedule(delay, callback) { timers.set(callback, now + delay); return () => timers.delete(callback); },
  });
  if (opened.status !== "ready") throw opened.error;
  const session = opened.session;
  const idList = () => session.getStory().messages.map(m => m.message_id).join(",");
  function tick(delta = 0) {
    now += delta;
    flushSync(() => {
      for (const [callback, due] of [...timers]) if (due <= now && timers.delete(callback)) callback();
    });
  }
  flushSync(() => createRoot(document.querySelector("#root")).render(createElement(GamePhone, { game, media, session })));
  click(button("Сообщения")); chat("Прогулка"); await frames();
  check(button("Шаг назад").disabled && button("К предыдущему выбору").disabled, "Нет фиктивных точек до выбора");
  const header = document.querySelector(".game-chat-header");
  check(header.scrollWidth <= header.clientWidth + 1, "Все кнопки помещаются в узкую шапку");
  for (const label of ["Шаг назад", "К предыдущему выбору", "Ускорить прочитанное"]) {
    const rect = button(label).getBoundingClientRect();
    check(rect.width >= 44 && rect.height >= 44 && rect.right <= header.getBoundingClientRect().right + 1,
      `Доступная область нажатия: ${label}`);
  }
  click(button("Договорились")); tick(); tick();
  click(button("Продолжить в чате «Маршрут прогулки»")); await frames();
  const [oldIncoming] = timers.keys(); tick(1000);
  check(idList() === "agree_reply,park_photo", "Сценарий доставил вложение в другой чат");
  check(!button("Шаг назад").disabled && !button("К предыдущему выбору").disabled, "Два отдельных действия доступного отката");
  const [oldControl] = timers.keys();
  click(button("Шаг назад")); await frames();
  if (location.search.includes("animations")) check([...document.querySelectorAll("li[data-chat-message]")].every(row => row.getAnimations().length === 0), "Откат не переанимирует сохранённую историю");
  check(idList() === "agree_reply" && !document.querySelector(".game-chat-history img[alt='Изображение']"), "Видимое вложение исчезло после отката");
  check(!!button("Продолжить историю после отката") && timers.size === 0, "Появилась явная пауза без таймера");
  flushSync(() => { oldIncoming(); oldControl(); }); tick(10000);
  check(idList() === "agree_reply", "Устаревшие callbacks не возвращают убранное сообщение");
  click(button("Домой")); click(button("Галерея")); await frames();
  check(document.querySelector(".game-gallery-progress").textContent === "Открыто 1 / 1", "Полученное медиа осталось в коллекции");
  click(button("Домой")); click(button("Сообщения")); chat("Маршрут прогулки"); await frames();
  check(timers.size === 0 && !!button("Продолжить историю после отката"), "Навигация не снимает паузу");
  click(button("Продолжить историю после отката")); tick(1000);
  check(idList() === "agree_reply,park_photo", "Осознанное продолжение восстанавливает нормальную доставку");
  click(button("К предыдущему выбору")); await frames();
  check(idList() === "" && document.querySelector(".game-chat-header h1").textContent === "Прогулка", "Возврат к развилке восстановил правильный чат");
  check(!button("Договорились") && !button("Давай обсудим"), "До явного продолжения выбор не активен");
  click(button("Продолжить историю после отката")); await frames();
  click(button("Давай обсудим")); tick(); tick(); tick(1000);
  check(idList() === "discuss_reply,discuss_plan", "Выбран другой маршрут без старого будущего");
  await session.flush();
  const saved = JSON.parse(saves.get(JSON.stringify({ gameId: game.manifest.id, kind: "current" })));
  check(saved.story.messages.map(m => m.message_id).join(",") === idList(), "Автосохранение содержит новую ветку");
  result.dataset.status = "passed";
}
run().catch(error => { result.dataset.status = "failed"; result.textContent += `\n✗ ${error.stack || error}`; console.error(error); });
