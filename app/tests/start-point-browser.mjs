import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { GamePhone } from "../src/GamePhone.tsx";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";

// Runtime UI test: inject author entries into the existing neutral transfers fixture.
const withLocale=location.search.includes("locale");
const withNames = location.search.includes("with-names");
const root = new URL(withNames ? "./fixtures/game-v1-start-point/" : "./fixtures/game-v1-transfers/", document.baseURI);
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
    if (withLocale && path==="locale/en.json") return JSON.stringify({
      "chat/walk/title":"Walking route","message/park_photo/text":"Hello, {player_name}!",
      "message/agree_reply/text":"Agreed","start/agreed/title":"Morning — agreed","character/mira/display_name":"Mira"
    });
    const response = await fetch(new URL(path, root));
    if (!response.ok) throw new Error(path);
    const text = await response.text();
    if (withLocale && path==="game.json") return JSON.stringify({...JSON.parse(text),translations:[{language:"en",file:"locale/en.json"}]});
    if (path !== "game.json" || withNames) return text;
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
  if (withNames) {
    await frames();
    check(session.needsPlayerName() && !!document.querySelector("#player-name"), "Имя предлагается при первом запуске");
    function enterName(name) {
      const field = document.querySelector("#player-name");
      flushSync(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, name);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    enterName("Алекс"); click(button("Начать игру")); await frames(); await session.flush(); await frames();
    check(session.getPlayerName() === "Алекс" && !session.needsPlayerName(), "Первый запуск сохраняет выбранное имя");
    click(button("Сообщения")); await frames();
    click([...document.querySelectorAll(".game-chat-list .game-chat-title")].find(node => node.textContent === "Прогулка")?.closest("button"));
    click(button("Договорились")); tick(); tick(); await frames();
    click(button("Продолжить в чате «Маршрут прогулки»")); tick(1000); await frames();
    check(document.querySelector(".game-chat-history").textContent.includes("Привет, Алекс!"), "Шаблон имени виден в тексте реплики");
    check(session.getStory().messages.some(message => message.text?.includes("{player_name}")), "Снимок хранит исходный шаблон, а не изменённый текст");
    if(withLocale) {
      const canonical=JSON.stringify(session.getStory());
      click(button("Домой")); click(button("Настройки")); await frames();
      const locale=document.querySelector('select[aria-label="Язык"]');
      flushSync(()=>{ locale.value="en"; locale.dispatchEvent(new Event("change",{bubbles:true})); });
      await frames(); await session.flush();
      check(document.querySelector('h1').textContent==="Settings" && session.getSettings().language==="en","English interface reacts instantly");
      check([...document.querySelectorAll('#story-start-point option')].some(option=>option.textContent==="Morning — agreed"),"Author start point translated");
      check(JSON.stringify(session.getStory())===canonical,"Language does not mutate canonical story");
      click(button("Home")); click(button("Messages")); await frames();
      click([...document.querySelectorAll(".game-chat-list .game-chat-title")].find(node=>node.textContent==="Walking route").closest("button")); await frames();
      check(document.querySelector(".game-chat-history").textContent.includes("Hello, Алекс!"),"Previous message is translated and custom name retained");
      check(document.querySelector(".game-chat-history").textContent.includes("Mira"),"Character display name is translated");
      click(button("Home")); click(button("Settings")); await frames();
      const englishLocale=document.querySelector('select[aria-label="Language"]');
      flushSync(()=>{ englishLocale.value="ru"; englishLocale.dispatchEvent(new Event("change",{bubbles:true})); });
      await frames(); await session.flush();
      check(session.getSettings().language==="ru" && document.querySelector("h1").textContent==="Настройки","Return to Russian");
      click(button("Домой")); await frames();
    }
    click(button("Домой") || button("Настройки")); if(document.querySelector("[data-screen=home]")) click(button("Настройки")); await frames();
    click(button("Сохранить в слот 1")); await frames(); await session.flush(); await frames();
    const point = document.querySelector("#story-start-point");
    flushSync(() => { point.value = "agreed"; point.dispatchEvent(new Event("change", { bubbles: true })); });
    click(button("Начать с точки")); await frames();
    check(!!document.querySelector("#player-name"), "Начало с авторской точки разрешает другое имя");
    enterName("Лев"); click(button("Подтвердить")); await frames(); await session.flush(); await frames();
    check(session.getPlayerName() === "Лев" && session.getStory().startPointId === "agreed", "Новая точка хранит собственное имя");
    click(button("Настройки")); await frames(); click(button("Загрузить слот 1")); click(button("Подтвердить"));
    await frames(); await session.flush(); await frames();
    check(session.getPlayerName() === "Алекс", "Ручной слот восстанавливает прежнее имя");
    check(session.getCollection().openedMediaIds.includes("park"), "Медиа сохранено до сброса");
    click(button("Настройки")); await frames();
    const settings = { ...session.getSettings(), speed: 2 };
    flushSync(() => session.setSettings(settings));
    await session.flush(); await frames();
    click(button("Полный сброс прогресса")); await frames();
    check(document.querySelector("dialog").textContent.includes("необратимо") && document.querySelector("dialog").textContent.includes("ручные сохранения"), "Сброс отдельно предупреждает об удалении");
    click(button("Отмена")); await frames();
    check(session.getCollection().openedMediaIds.includes("park") && (await session.inspectSlot("slot-1")).status === "saved", "Отмена сброса сохраняет коллекцию и слоты");
    click(button("Полный сброс прогресса")); await frames();
    enterName("Мира"); click(button("Подтвердить")); await frames(); await session.flush(); await frames();
    check(session.getPlayerName() === "Мира" && session.getStory().messages.length === 0, "После сброса новое чистое прохождение");
    check(session.getCollection().openedMediaIds.length === 0 && !session.isMessageRead("agree_reply"), "Сброс очищает коллекцию и отметки прочтения");
    check((await session.inspectSlot("slot-1")).status === "empty" && session.getSettings().speed === 2, "Слот удалён, параметры сохранены");
    click(button("Галерея")); await frames();
    check(document.querySelector(".game-gallery-progress").textContent === "Открыто 0 / 1", "Галерея вновь закрыта");
    result.dataset.status = "passed";
    return;
  }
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
