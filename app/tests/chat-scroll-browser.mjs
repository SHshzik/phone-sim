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
      if (path === "contacts.json") return JSON.stringify([
        { id: "mira", character_id: "mira", description: "Карточка Миры", initially_available: true, avatar_path: "media/bench.webp" },
        { id: "guest", character_id: "guest", description: "Карточка Льва", initially_available: true },
        { id: "hidden", character_id: "hidden", description: "Закрытый контакт", initially_available: false },
      ]);
      if (path === "social.json") return JSON.stringify({
        apps: [{ id: "social", display_name: "Локальная лента" }],
        profiles: [
          { id: "alias", app_id: "social", handle: "alias", display_name: "Псевдоним", character_id: "mira", initially_available: true },
          { id: "author", app_id: "social", handle: "author", display_name: "Автор", avatar_path: "media/bench.webp", initially_available: true },
          { id: "hidden", app_id: "social", handle: "hidden", display_name: "Закрытый профиль", avatar_path: "media/bridge.JPG", initially_available: false },
        ],
        posts: [{ id: "post", profile_id: "author", text: "Тестовый пост", initially_published: true, media_ids: [], comments: [
          { id: "one", profile_id: "alias", text: "Первый комментарий" },
          { id: "two", profile_id: "author", text: "Второй комментарий" },
          { id: "three", profile_id: "hidden", text: "Закрытый комментарий" },
        ] }],
      });
      const file = await (await fetch(new URL(path, fixture))).json();
      if (path === "game.json") {
        file.initial_chat_ids = [chatId, "another"];
        Object.assign(file.files, { contacts: "contacts.json", social: "social.json" });
      }
      if (path === "media.json") return JSON.stringify(file.filter(({ id }) => ["park_chat", "fountain"].includes(id)));
      if (path === "characters.json") {
        file[1].avatar_path = "media/clouds.jpeg";
        file.push({ id: "guest", display_name: "Лев", avatar_path: "media/bridge.JPG" });
        file.push({ id: "hidden", display_name: "Закрытый персонаж", avatar_path: "media/bench.webp" });
      }
      if (path === "chats.json") {
        file[0].member_ids.push("guest");
        file.push({ id: "another", title: "Второй чат", member_ids: ["player", "guest"] });
      }
      if (path === "attachments.json") file.commands = [
        message("history_0", { sender_id: "guest" }),
        ...Array.from({ length: 27 }, (_, index) => message(`history_${index + 1}`)),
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
  const render = session => flushSync(() => root.render(createElement(GamePhone, { game, session, media })));
  const deliver = (times = 1) => flushSync(() => {
    for (let index = 0; index < times; index++) {
      if (!timer) throw new Error("Нет запланированного шага");
      timer();
    }
  });

  const session = await open();
  render(session);
  const avatar = selector => document.querySelector(selector);
  const imagePath = node => node?.querySelector("img")?.getAttribute("src");
  const uses = (node, path) => imagePath(node) === new URL(path, fixture).href;
  const fallback = node => node?.matches(".game-avatar") && !imagePath(node) && node.textContent === "";
  const start = session.getStory();
  const gallery = session.getGallery();
  click(button("☷ Контакты"));
  check(uses(avatar(".game-contacts article:first-child .game-avatar"), "media/bench.webp") &&
    uses(avatar(".game-contacts article:nth-child(2) .game-avatar"), "media/bridge.JPG") &&
    document.querySelectorAll(".game-contacts article").length === 2, "Контакты учитывают приоритет и доступность");
  click(button("Домой"));
  click(button("◇ Локальная лента"));
  click(button("Профили"));
  const catalog = [...document.querySelectorAll(".game-social .game-social-card")];
  check(catalog.length === 2 && fallback(catalog[0].querySelector(".game-avatar")) &&
    uses(catalog[1], "media/bench.webp"), "Псевдоним не раскрывает аватар персонажа, закрытый профиль скрыт");
  check(session.getStory() === start && JSON.stringify(session.getGallery()) === JSON.stringify(gallery),
    "Показ аватаров не меняет историю и галерею");
  click(catalog[1]);
  click(button("Подписаться"));
  click(button("Открыть публикацию"));
  const comments = [...document.querySelectorAll(".game-social-comments li")];
  check(comments.length === 2 && fallback(comments[0].querySelector(".game-avatar")) &&
    uses(comments[1], "media/bench.webp"), "Комментарии используют только аватары видимых профилей");
  click(button("Домой"));
  click(button("✉ Сообщения"));
  check(fallback(avatar(".game-chat-list button:first-child .game-avatar")) &&
    uses(avatar(".game-chat-list button:nth-child(2) .game-avatar"), "media/bridge.JPG"), "Личный чат показывает собеседника, группа — серый круг");
  click(document.querySelector(".game-chat-list button:nth-child(2)"));
  check(uses(avatar("header .game-avatar"), "media/bridge.JPG"), "В заголовке личного чата аватар собеседника");
  click(button("К списку переписок"));
  click(document.querySelector(".game-chat-list button"));
  check(fallback(avatar("header .game-avatar")), "В заголовке группы серый круг");
  deliver(28);
  check(count() === 28 && bottom(), "Пакет доставок заканчивается внизу");
  check(uses(avatar("[data-chat-message] .game-avatar"),
    "media/bridge.JPG"), "В истории группы показаны аватары разных отправителей");
  const incomingAvatar = avatar("[data-chat-message]:last-child .game-avatar");
  const size = incomingAvatar.getBoundingClientRect();
  check(uses(incomingAvatar, "media/clouds.jpeg") && size.width === size.height &&
    getComputedStyle(incomingAvatar).borderRadius === "50%" &&
    getComputedStyle(incomingAvatar.querySelector("img")).objectFit === "cover", "Аватар отправителя круглый и обрезается в квадрате");
  const x = size.left + size.width / 2;
  const y = size.top + size.height / 2;
  flushSync(() => {
    incomingAvatar.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, clientX: x, clientY: y }));
    incomingAvatar.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: y }));
  });
  check(count() === 28, "Нажатие на аватар не ускоряет доставку");
  region().scrollTop = 60;
  const broken = incomingAvatar.querySelector("img");
  broken.src = "data:image/png;base64,AAAA";
  await broken.decode().catch(() => undefined);
  await frames();
  check(fallback(incomingAvatar) && incomingAvatar.getBoundingClientRect().height === size.height &&
    region().scrollTop === 60, "Ошибка декодирования показывает круг прежнего размера и сохраняет позицию");
  region().scrollTop = region().scrollHeight;
  region().scrollTop -= 12;
  deliver();
  check(count() === 29 && bottom(), "Входящее сообщение при прокрутке немного вверх");
  region().scrollTop = 0;
  click(button("manual"));
  check(count() === 30 && bottom(), "Ручной ответ при прокрутке далеко вверх");
  check(fallback(avatar(".message--outgoing:last-child .game-avatar")) &&
    region().querySelector(".message--outgoing:last-child .message-sender").textContent.includes("Саша"),
    "Исходящая реплика группы показывает автора без инициалов в круге");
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
  check(uses(avatar(".game-poll .game-avatar"), "media/clouds.jpeg"), "Опрос показывает аватар организатора");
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
