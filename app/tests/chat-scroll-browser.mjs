import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { GamePhone } from "../src/GamePhone.tsx";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";

const fixture = new URL("./fixtures/game-v1-media/", document.baseURI);
const result = document.querySelector("#result");
const root = createRoot(document.querySelector("#root"));
const pendingMedia = new URL("media/park.png", fixture);
const chatId = "park_chat";
const message = (id, fields = {}) => ({
  id, type: "message", message_id: id, chat_id: chatId, sender_id: "mira", text: id, ...fields,
});

function check(condition, label) {
  if (!condition) throw new Error(label);
  result.textContent += `\n✓ ${label}`;
}

function button(label) {
  const match = [...document.querySelectorAll("button")].find(node => node.textContent.trim() === label);
  if (!match) throw new Error(`Кнопка «${label}» отсутствует`);
  return match;
}

const click = node => flushSync(() => node.click());
const region = () => document.querySelector(".game-phone .messages");
const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const bottom = () => Math.abs(region().scrollHeight - region().clientHeight - region().scrollTop) <= 1;
const count = () => region().querySelectorAll("[data-chat-message]").length;

async function run() {
  const game = await loadValidatedGamePackage({
    async readText(path) {
      const file = await (await fetch(new URL(path, fixture))).json();
      if (path === "game.json") file.initial_chat_ids = [chatId, "another"];
      if (path === "characters.json") file.push({ id: "guest", display_name: "Лев" });
      if (path === "chats.json") {
        file[0].member_ids.push("guest");
        file.push({ id: "another", title: "Второй чат", member_ids: ["player", "guest"] });
      }
      if (path === "attachments.json") file.commands = [
        ...Array.from({ length: 28 }, (_, index) => message(`history_${index}`)),
        message("incoming"),
        message("manual", { sender_id: "player" }),
        { id: "auto", type: "choice", chat_id: chatId, options: [{ id: "yes", message_id: "yes", text: "Да" }] },
        ...["quick_a", "quick_b"].map(id => message(id)),
        message("photo", { media_id: "park_chat" }),
        { id: "reaction", type: "set_message_reaction", chat_id: chatId, target_message_id: "photo", sender_id: "guest", emoji: "👍" },
        { id: "delete", type: "delete_message", chat_id: chatId, target_message_id: "photo", sender_id: "mira" },
        { id: "time", type: "advance_time", minutes: 1 },
        { id: "poll", type: "poll", chat_id: chatId, sender_id: "mira", message_id: "poll_result", question: "Где встречаемся?",
          options: [{ id: "park", text: "Парк" }, { id: "cafe", text: "Кафе" }], npc_votes: [], tie_break_order: ["park", "cafe"] },
        message("gif", { media_id: "fountain" }),
        message("last"),
      ];
      return JSON.stringify(file);
    },
  });
  const media = await prepareGameMedia(game, {
    find: path => ({
      url: new URL(path, fixture).href,
      readBytes: async () => new Uint8Array(await (await fetch(new URL(path, fixture))).arrayBuffer()),
    }),
  });
  let timer;
  let now = 0;
  const open = async () => {
    const files = new Map();
    const opened = await openPersistentSession(game, {
      media,
      repository: createSaveRepository({
        read: async address => files.get(address.kind) ?? null,
        write: async (address, json) => { files.set(address.kind, json); },
        listSlots: async () => [],
      }),
      savedAt: () => "2026-12-29T12:00:00Z",
      now: () => now,
      schedule(delay, callback) {
        const step = () => { timer = undefined; now += delay; callback(); };
        timer = step;
        return () => { if (timer === step) timer = undefined; };
      },
    });
    if (opened.status !== "ready") throw opened.error;
    return opened.session;
  };
  const render = session => flushSync(() => root.render(createElement(GamePhone, { game, session, decodeError: media.decodeError })));
  const deliver = (times = 1) => flushSync(() => {
    for (let index = 0; index < times; index++) {
      if (!timer) throw new Error("Нет запланированного шага");
      timer();
    }
  });

  const session = await open();
  render(session);
  click(button("✉ Сообщения"));
  click(document.querySelector(".game-chat-list button"));
  deliver(28);
  check(count() === 28 && bottom(), "Пакет доставок заканчивается внизу");
  region().scrollTop -= 12;
  deliver();
  check(count() === 29 && bottom(), "Входящее сообщение при прокрутке немного вверх");
  region().scrollTop = 0;
  click(button("manual"));
  check(count() === 30 && bottom(), "Ручной ответ при прокрутке далеко вверх");
  region().scrollTop = 0;
  flushSync(() => session.setSettings({ ...session.getSettings(), autoReplies: true }));
  check(region().scrollTop === 0 && count() === 30, "Настройки не меняют позицию");
  deliver();
  check(count() === 31 && bottom(), "Автоответ при прокрутке далеко вверх");
  region().scrollTop = 0;
  deliver(2);
  check(count() === 33 && bottom(), "Быстрая доставка двух сообщений");
  region().scrollTop = 0;
  deliver();
  const photo = region().querySelector(`img[src="${pendingMedia.href}"]`);
  check(count() === 34 && bottom() && photo && !photo.complete, "Фото прокручивает чат ещё до загрузки");
  // Exercise late layout even though production thumbnails reserve their height.
  photo.addEventListener("load", () => { photo.parentElement.style.height = "340px"; }, { once: true });
  await photo.decode();
  await frames();
  check(bottom(), "После увеличения высоты загруженного фото виден нижний край");
  const attachment = photo.closest("button");
  region().scrollTop = 60;
  click(attachment);
  click(button("Закрыть"));
  await frames();
  check(region().scrollTop === 60 && count() === 34, "Viewer возвращает к прежней позиции, без доставки");
  deliver();
  check(region().scrollTop === 60 && count() === 34 && region().querySelector(".game-reaction"), "Реакция сохраняет позицию");
  deliver();
  check(region().scrollTop === 60 && count() === 34 && region().textContent.includes("Сообщение удалено"), "Удаление сохраняет позицию");
  deliver();
  check(region().scrollTop === 60 && count() === 34 && document.querySelector(".game-clock time").textContent === "09:01",
    "Смена времени сохраняет позицию");
  click(button("Парк"));
  check(count() === 35 && bottom(), "Итоги опроса прокручивают историю как новая запись");
  region().scrollTop = 0;
  deliver();
  const gif = region().querySelector('img[alt="GIF"]');
  check(count() === 36 && bottom() && gif, "Доставка GIF прокручивает чат");
  click(button("К списку переписок"));
  click([...document.querySelectorAll(".game-chat-list button")].find(node => node.textContent.includes("Второй чат")));
  await gif.decode();
  await frames();
  check(count() === 0 && region().scrollTop === 0, "Загрузка GIF после смены чата не меняет чужую историю");
  render(await open());
  check(count() === 0 && region().scrollTop === 0, "Замена сессии с открытым чатом");
  result.dataset.status = "passed";
}

run().catch(error => {
  result.dataset.status = "failed";
  result.textContent += `\n✗ ${error}\n${error.stack ?? ""}`;
});
