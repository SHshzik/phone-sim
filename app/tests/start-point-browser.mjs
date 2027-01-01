import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { GamePhone } from "../src/GamePhone.tsx";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";

// Runtime UI test: inject author entries into the existing neutral transfers fixture.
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
const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

async function run() {
  const game = await loadValidatedGamePackage({ async readText(path) {
    const response = await fetch(new URL(path, root));
    if (!response.ok) throw new Error(path);
    const text = await response.text();
    if (path !== "game.json") return text;
    const manifest = JSON.parse(text);
    if (!location.search.includes("no-points")) manifest.start_points = [
      { id: "ordinary", title: "Обычная точка", chapter_id: "evening", episode_id: "start" },
      { id: "agreed", title: "Утро — договорились", chapter_id: "morning", episode_id: "next_morning", advance_minutes: 1440, variable_overrides: [{ variable_id: "agreed", value: true }] },
      { id: "disagreed", title: "Утро — не договорились", chapter_id: "morning", episode_id: "next_morning", variable_overrides: [{ variable_id: "agreed", value: false }] },
    ];
    return JSON.stringify(manifest);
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
  function tick(delta = 0) {
    now += delta;
    flushSync(() => {
      for (const [callback, due] of [...timers]) if (due <= now && timers.delete(callback)) callback();
    });
  }
  flushSync(() => createRoot(document.querySelector("#root")).render(createElement(GamePhone, { game, media, session })));
  click(button("Настройки")); await frames();
  let select = document.querySelector("#story-start-point");
  if (location.search.includes("no-points")) {
    check(!select && !button("Начать с точки") && !!button("Новая игра"), "Нет автоматически созданных точек; обычная новая игра есть");
    result.dataset.status = "passed";
    return;
  }
  check([...select.options].map(x => x.value).join(",") === ",ordinary,agreed,disagreed", "Только авторские точки и порядок манифеста");
  check(button("Начать с точки").disabled && !!button("Новая игра"), "Требуется выбор; обычный старт отдельно");
  const rect = select.getBoundingClientRect();
  check(rect.width <= document.querySelector(".game-settings").clientWidth && rect.height >= 44, "Поле помещается в телефон");
  function choose(id) {
    select = document.querySelector("#story-start-point");
    flushSync(() => { select.value = id; select.dispatchEvent(new Event("change", { bubbles: true })); });
    check(!button("Начать с точки").disabled, "Выбор включает кнопку");
  }
  choose("agreed"); click(button("Начать с точки")); await frames();
  check(document.querySelector("dialog").textContent.includes("Утро — договорились"), "Подтверждение называет точку");
  check(document.querySelector("dialog").textContent.includes("Ручные слоты"), "Подтверждение описывает сохранения");
  click(button("Отмена")); await frames();
  check(session.getStory().cursor.episodeId === "start", "Отмена ничего не меняет");
  click(button("Начать с точки")); click(button("Подтвердить")); await frames();
  await session.flush(); await frames();
  check(session.getStory().startPointId === "agreed" && session.getStory().variables.agreed === true && session.getStory().storyMinutes === 1980, "Выбранная предыстория начала прохождение");
  check(session.getStory().messages.length === 0 && document.querySelector("[data-screen=home]"), "Нет старых реплик; телефон вернулся домой");
  click(button("Сообщения")); tick(); tick(); await frames();
  check(session.getStory().visitedEpisodeIds.includes("ending_walk"), "Первая предыстория ведёт в нужную ветку");
  click(button("Домой")); click(button("Настройки")); await frames();
  choose("disagreed"); click(button("Начать с точки")); click(button("Подтвердить")); await frames(); await session.flush(); await frames();
  check(session.getStory().startPointId === "disagreed" && session.getStory().variables.agreed === false, "Вторая точка той же главы с другим baseline");
  click(button("Сообщения")); tick(); tick(); await frames();
  check(session.getStory().visitedEpisodeIds.includes("ending_home"), "Вторая предыстория ведёт в другую ветку");
  click(button("Домой")); click(button("Настройки")); await frames();
  click(button("Новая игра")); click(button("Подтвердить")); await frames(); await session.flush(); await frames();
  check(session.getStory().cursor.episodeId === "start" && session.getStory().startPointId === undefined, "Обычная новая игра по-прежнему начинается штатно");
  result.dataset.status = "passed";
}
run().catch(error => { result.dataset.status = "failed"; result.textContent += `\n✗ ${error.stack || error}`; console.error(error); });
