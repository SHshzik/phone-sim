import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { GamePhone } from "../src/GamePhone.tsx";
import { GamePackageValidationError, loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
import { createCurrentSave, serializeSave } from "../src/save-data.ts";
import { createInitialStoryState, getNextStoryCommand, selectChoice, stepStory } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1-media/", document.baseURI);
const result = document.querySelector("#result");
const root = createRoot(document.querySelector("#root"));
const pendingMedia = new URL("media/park.png", fixture);
const chatId = "park_chat";
const longText = "https://example.invalid/" + "a".repeat(90);
const longChoice = "Подтвердить" + "я".repeat(65);
const choiceHint = "Продолжить разговор позже";
const longProfile = "Псевдоним" + "ДлинноеИмя".repeat(7);
const longComment = "Комментарий" + "а".repeat(95);
const postPhotos = {
  "media/post-city.png": new URL("../game-social-comments/media/02_city.png", document.baseURI),
  "media/post-coffee.png": new URL("../game-social-comments/media/01_coffee.png", document.baseURI),
  "media/locked.jpg": new URL("../game/media/cafe_sign.jpg", document.baseURI),
};
const resourceUrl = path => postPhotos[path] ?? new URL(path, fixture);
const message = (id, fields = {}) => ({
  id, type: "message", message_id: id, chat_id: chatId, sender_id: "mira", text: id, ...fields,
});

function check(condition, label) {
  if (!condition) throw new Error(label);
  result.textContent += `\n✓ ${label}`;
}

function button(label) {
  const match = [...document.querySelectorAll("button")].find(node =>
    node.getAttribute("aria-label") === label || node.textContent.trim() === label);
  if (!match) throw new Error(`Кнопка «${label}» отсутствует`);
  return match;
}

const click = node => flushSync(() => node.click());
const region = () => document.querySelector(".game-phone .messages");
const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const bottom = () => Math.abs(region().scrollHeight - region().clientHeight - region().scrollTop) <= 1;
const count = () => region().querySelectorAll("[data-chat-message]").length;
const testAnimations = new URLSearchParams(location.search).has("animations");
function checkEntrance(duration, label) {
  if (!testAnimations) return;
  const row = region().querySelector("li[data-chat-message]:last-child");
  const animations = row.getAnimations();
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  check(reduced ? animations.length === 0 : animations.length === 1 && animations[0].effect.getTiming().duration === duration, label);
}
function checkNoEntrance(label) {
  if (testAnimations) check([...region().querySelectorAll("li[data-chat-message]")].every(row => row.getAnimations().length === 0), label);
}
const viewer = () => document.querySelector(".game-viewer:modal");
const revealButton = () => viewer()?.querySelector(".game-viewer-reveal");

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 60 && !predicate(); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  if (!predicate()) throw new Error("Интерфейс не завершил обновление");
}

// An external WebKitGTK runner can capture the current view and deliver native keys.
async function checkpoint(stage) {
  if (!new URLSearchParams(location.search).has("viewer-checkpoints")) return;
  await frames();
  await new Promise(resolve => {
    result.addEventListener("viewer-continue", resolve, { once: true });
    result.dataset.viewerStage = stage;
  });
  delete result.dataset.viewerStage;
}

async function run() {
  const game = await loadValidatedGamePackage({
    async readText(path) {
      if (path === "contacts.json") return JSON.stringify([
        { id: "mira", character_id: "mira", description: longText, initially_available: true, avatar_path: "media/bench.webp",
          links: [
            { id: "talk", type: "chat", chat_id: chatId, initially_revealed: true },
            { id: "alias", type: "social_profile", app_id: "social", profile_id: "alias", initially_revealed: false },
          ] },
        { id: "guest", character_id: "guest", description: "Карточка Льва", initially_available: true },
        { id: "hidden", character_id: "hidden", description: "Закрытый контакт", initially_available: false },
      ]);
      if (path === "social.json") return JSON.stringify({
        apps: [
          { id: "social", display_name: "Локальная лента" },
          { id: "other", display_name: "Вторая лента" },
        ],
        profiles: [
          { id: "alias", app_id: "social", handle: "alias".repeat(9), display_name: longProfile, character_id: "mira", initially_available: true },
          { id: "author", app_id: "social", handle: "author", display_name: "Автор", avatar_path: "media/bench.webp",
            description: longText, initially_available: true },
          { id: "other_author", app_id: "other", handle: "other", display_name: "Другой автор", initially_available: true },
          { id: "hidden", app_id: "social", handle: "hidden", display_name: "Закрытый профиль", avatar_path: "media/bridge.JPG", initially_available: false },
        ],
        posts: [
          { id: "later", profile_id: "author", text: "Новый пост", initially_published: false, media_ids: [] },
          { id: "post", profile_id: "author", text: "Тестовый пост", initially_published: true, media_ids: [],
            comments: [
              { id: "one", profile_id: "alias", text: "Первый комментарий" },
              { id: "two", profile_id: "author", text: "Второй комментарий" },
              { id: "three", profile_id: "hidden", text: "Закрытый комментарий" },
            ],
            comment_options: [{ id: "thanks", text: "Спасибо за запись" }],
          },
          { id: "photos", profile_id: "author", text: longText, initially_published: true, media_ids: ["post_city", "post_coffee"],
            comment_options: [{ id: "ask", text: "Спросить о снимках", next_node_id: "answer" }],
            comment_story: { nodes: [
              { id: "answer", replies: [{ id: "reply", profile_id: "author", text: "Снимки сделаны утром" }], options: [
                { id: "finish", text: longComment, next_node_id: "end" },
                { id: "leave", text: "Поблагодарить" },
              ] },
              { id: "end", replies: [{ id: "reply", profile_id: "alias", text: "Увидимся завтра" }] },
            ] },
          },
          { id: "other_post", profile_id: "other_author", text: "Запись второй сети", initially_published: true, media_ids: ["fountain"] },
        ],
      });
      const file = await (await fetch(new URL(path, fixture))).json();
      if (path === "game.json") {
        file.initial_chat_ids = [chatId, "another"];
        Object.assign(file.files, { contacts: "contacts.json", social: "social.json" });
      }
      if (path === "media.json") return JSON.stringify([
        ...file.filter(({ id }) => ["park_chat", "fountain"].includes(id))
          .map(item => ({ ...item, nsfw: true })),
        { id: "locked", kind: "image", path: "media/locked.jpg", gallery_group: "Прогулка" },
        { id: "post_city", kind: "image", path: "media/post-city.png", nsfw: true, collectible: false },
        { id: "post_coffee", kind: "image", path: "media/post-coffee.png", collectible: false },
      ]);
      if (path === "characters.json") {
        file[1].avatar_path = "media/clouds.jpeg";
        file.push({ id: "guest", display_name: "Лев", avatar_path: "media/bridge.JPG" });
        file.push({ id: "hidden", display_name: "Сосед" + "ДлинноеИмя".repeat(7) });
      }
      if (path === "chats.json") {
        file[0].title = "Поездка " + "ДлинноеНазвание".repeat(5);
        file[0].member_ids.push("guest");
        file.push({ id: "another", title: "Второй чат", member_ids: ["player", "guest"] });
      }
      if (path === "attachments.json") file.commands = [
        message("history_0", { sender_id: "guest" }),
        ...Array.from({ length: 27 }, (_, index) => message(`history_${index + 1}`)),
        message("incoming"),
        message("manual", { sender_id: "player" }),
        { id: "auto", type: "choice", chat_id: chatId, options: [{ id: "yes", message_id: "yes", text: "Да" }] },
        message("quick_a"),
        message("quick_b", { text: longText }),
        message("photo", { media_id: "park_chat", text: "Подпись к фото" }),
        { id: "reaction", type: "set_message_reaction", chat_id: chatId, target_message_id: "photo", sender_id: "guest", emoji: "👍" },
        { id: "delete", type: "delete_message", chat_id: chatId, target_message_id: "photo", sender_id: "mira", reveal_to_player: true },
        { id: "time", type: "advance_time", minutes: 1 },
        { id: "poll", type: "poll", chat_id: chatId, sender_id: "mira", message_id: "poll_result", question: "Где встречаемся?",
          options: [{ id: "park", text: "Парк" }, { id: "cafe", text: "Кафе" }], npc_votes: [], tie_break_order: ["park", "cafe"] },
        message("gif", { media_id: "fountain", text: undefined }),
        message("last"),
        { id: "publish", type: "publish_social_post", app_id: "social", post_id: "later" },
        { id: "wait", type: "wait_for_action", chat_id: chatId,
          action: { type: "subscribe_social_profile", app_id: "other", profile_id: "other_author" } },
        { id: "wait_view", type: "wait_for_action", chat_id: chatId,
          action: { type: "view_social_post", app_id: "other", post_id: "other_post" } },
        message("resumed"),
        { id: "long_choice", type: "choice", chat_id: chatId, options: [
          { id: "long", message_id: "long_answer", text: longChoice, consequence_hint: choiceHint },
          { id: "short", message_id: "short_answer", text: "Короткий ответ" },
        ] },
        message("private", { text: "Скрытый оригинал", media_id: "post_city" }),
        { id: "delete_private", type: "delete_message", chat_id: chatId, target_message_id: "private", sender_id: "mira" },
        { id: "unlock_neighbor", type: "unlock_contact", contact_id: "hidden" },
        { id: "known_alias", type: "reveal_contact_link", contact_id: "mira", link_id: "alias" },
      ];
      return JSON.stringify(file);
    },
  });
  const media = await prepareGameMedia(game, {
    find: path => ({
      url: resourceUrl(path).href,
      readBytes: async () => new Uint8Array(await (await fetch(resourceUrl(path))).arrayBuffer()),
    }),
  });
  let timer;
  let now = 0;
  let writeCount = 0;
  let failSlotWrite = false;
  const persisted = new Map();
  const open = async (packageData = game, files = new Map()) => {
    const key = ({ kind, slotId }) => slotId ?? kind;
    const opened = await openPersistentSession(packageData, {
      media,
      repository: createSaveRepository({
        read: async address => files.get(key(address)) ?? null,
        write: async (address, json) => {
          if (failSlotWrite && address.slotId === "slot-2") throw new Error("Тестовая ошибка записи");
          writeCount++;
          files.set(key(address), json);
        },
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
  const render = (session, packageData = game) =>
    flushSync(() => root.render(createElement(GamePhone, { game: packageData, session, media })));
  const deliver = (times = 1) => flushSync(() => {
    for (let index = 0; index < times; index++) {
      if (!timer) throw new Error("Нет запланированного шага");
      timer();
    }
  });

  let session = await open(game, persisted);
  const appearance = new URLSearchParams(location.search);
  const theme = appearance.get("theme");
  const fontSize = appearance.get("font-size");
  if (theme || fontSize) {
    session.setSettings({ ...session.getSettings(), ...(theme ? { theme } : {}), ...(fontSize ? { fontSize } : {}) });
    await session.flush();
  }
  render(session);
  const avatar = selector => document.querySelector(selector);
  const firstChat = () => document.querySelector(".game-chat-list button");
  const preview = () => firstChat()?.querySelector(".game-chat-preview");
  const noHorizontalScroll = element => element.scrollWidth <= element.clientWidth;
  const galleryArea = () => document.querySelector(".game-gallery");
  // The host can set the viewport to the dimensions left after native insets.
  function fitsViewport(element) {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
  }
  function hitsTarget(element, verticalFraction) {
    const { left, top, width, height } = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(left + width / 2, top + height * verticalFraction));
  }
  function viewerFits() {
    const phone = document.querySelector(".game-phone").getBoundingClientRect();
    const box = viewer().getBoundingClientRect();
    const image = viewer().querySelector("img");
    const rect = image.getBoundingClientRect();
    return getComputedStyle(image).objectFit === "contain" &&
      box.left === phone.left && box.right === phone.right && box.top === phone.top && box.bottom === phone.bottom &&
      rect.width > 0 && rect.height > 0 && rect.top >= box.top && rect.bottom <= box.bottom &&
      fitsViewport(viewer()) && noHorizontalScroll(viewer());
  }
  function closeFits() {
    const close = button("Закрыть");
    const header = viewer().querySelector(".game-viewer-header");
    const target = close.getBoundingClientRect();
    const media = viewer().querySelector(".game-media-frame").getBoundingClientRect();
    return header.children.length === 1 && header.firstElementChild === close &&
      close.getAttribute("aria-label") === "Закрыть" && close.textContent.trim() === "" &&
      close.querySelector('svg[aria-hidden="true"][focusable="false"] path') &&
      target.width === 44 && target.height === 44 && target.bottom <= media.top &&
      target.right === header.getBoundingClientRect().right && fitsViewport(close) &&
      hitsTarget(close, 0.1) && hitsTarget(close, 0.5);
  }
  async function checkReveal(preview, label) {
    await session.flush();
    const savedWrites = writeCount;
    const story = session.getStory();
    const slots = JSON.stringify(session.getGallery());
    const action = revealButton();
    check(action?.textContent.trim() === "Снять размытие" && viewerFits() &&
      viewer().querySelector(".game-media-blurred") && session.getSettings().blur && !timer,
    `${label}: полноэкранный просмотр с размытием и паузой`);
    check(closeFits() && document.activeElement === button("Закрыть"),
      `${label}: крестик 44 × 44 с доступным именем и начальным фокусом расположен над медиа`);
    action.focus();
    check(document.activeElement === action, `${label}: действие получает фокус с клавиатуры`);
    if (label === "Чат") await checkpoint("chat-key");
    if (label === "Галерея") await checkpoint("gallery-blurred");
    if (label === "Мета-вложение") await checkpoint("meta-viewer");
    if (revealButton()) click(action);
    await session.flush();
    check(!revealButton() && !viewer().querySelector(".game-media-blurred") &&
      (!preview || preview.classList.contains("game-media-blurred")) &&
      session.getSettings().blur && !timer && session.getStory() === story &&
      JSON.stringify(session.getGallery()) === slots && writeCount === savedWrites &&
      document.activeElement === button("Закрыть"),
    `${label}: раскрытие действует внутри просмотра, сохраняет паузу, настройку, состояние и файлы`);
    if (label === "Галерея") await checkpoint("gallery-revealed");
  }
  const socialArea = () => document.querySelector(".game-social");
  const commentsArea = () => document.querySelector(".game-social-comments");
  const socialLayout = () => noHorizontalScroll(socialArea()) &&
    noHorizontalScroll(document.querySelector(".game-app")) && socialArea().getBoundingClientRect().bottom <= systemBar().top;
  const imagePath = node => node?.querySelector("img")?.getAttribute("src");
  const uses = (node, path) => imagePath(node) === resourceUrl(path).href;
  const fallback = node => node?.matches(".game-avatar") && !imagePath(node) && node.textContent === "";
  let start = session.getStory();
  const gallery = session.getGallery();
  const homeTiles = () => [...document.querySelectorAll(".game-home button")].map(node => node.textContent.trim());
  const clock = () => document.querySelector(".game-clock").textContent;
  const systemBar = () => document.querySelector(".game-system-bar").getBoundingClientRect();
  const homeLayout = () => {
    const tile = button("Сообщения").getBoundingClientRect();
    const next = button("Галерея").getBoundingClientRect();
    return tile.top === next.top && tile.right <= next.left &&
      getComputedStyle(document.querySelector(".game-phone")).backgroundColor === (theme === "dark" ? "rgb(25, 38, 49)" : "rgb(232, 238, 241)");
  };
  check(homeTiles().join("|") === "Сообщения|Галерея|Контакты|Настройки|Локальная лента|Вторая лента" &&
    homeLayout() && clock() === "09:00День 1" && fitsViewport(document.querySelector(".game-clock")) &&
    !document.querySelector(".game-home-button"),
    "Домой показывает сетку доступных приложений, одни сюжетные часы и пустую системную зону");
  const phone = document.querySelector(".game-phone");
  const homeStyle = getComputedStyle(phone);
  const wallpaper = new Image();
  const wallpaperUrl = /^url\("(.*)"\)$/.exec(homeStyle.backgroundImage)?.[1];
  check(wallpaperUrl && new URL(wallpaperUrl).origin === location.origin &&
    homeStyle.backgroundSize === "cover" && homeStyle.backgroundPosition === "50% 50%" &&
    phone.scrollWidth === phone.clientWidth, "Домой использует локальные обои с центральным кадрированием без горизонтальной прокрутки");
  wallpaper.src = wallpaperUrl;
  await wallpaper.decode();
  check(wallpaper.naturalHeight > wallpaper.naturalWidth, "Штатные обои декодируются как портретное изображение");
  const galleryTile = button("Галерея");
  galleryTile.focus();
  check(document.activeElement === galleryTile &&
    (!galleryTile.matches(":focus-visible") || getComputedStyle(galleryTile).outlineWidth === "2px"),
  "Плитка получает фокус и показывает его в клавиатурном режиме");
  click(galleryTile);
  check(getComputedStyle(phone).backgroundImage === "none", "Обои скрыты в приложении и появляются только на Домой");
  const home = button("Домой");
  const target = home.getBoundingClientRect();
  check(document.querySelector(".game-gallery") && target.width >= 44 && target.height >= 44 &&
    getComputedStyle(home).borderRadius === "50%" &&
    Math.abs(target.left + target.right - systemBar().left - systemBar().right) < 1 &&
    target.top >= systemBar().top && fitsViewport(home) && hitsTarget(home, 0.5) && hitsTarget(home, 0.9),
  "В галерее одна центральная круглая кнопка Домой в пределах экрана");
  const closed = [...galleryArea().querySelectorAll('.game-gallery-lock')];
  click(closed[0]);
  check(galleryArea().textContent.includes("Открыто 0 / 3") && closed.length === 3 &&
    closed.every(node => !node.querySelector("img, button, [src]") && !node.closest("button")) &&
    !galleryArea().querySelector("img, button") && session.getGalleryResource("locked") === undefined &&
    !viewer() && !timer && session.getStory() === start && noHorizontalScroll(galleryArea()),
  "Закрытая коллекция показывает три нейтральных слота без превью, URL и действия открытия");
  click(home);
  click(button("Вторая лента"));
  check(document.querySelector("header h1").textContent === "Вторая лента", "Вторая соцсеть открывается по авторскому имени");
  check(socialArea().textContent === "В ленте пока нет публикаций." &&
    button("Лента").getAttribute("aria-pressed") === "true" && socialLayout(), "Пустая лента остаётся читаемой");
  click(button("Домой"));
  click(button("Настройки"));
  const settingsArea = () => document.querySelector(".game-settings");
  const toggles = () => [...settingsArea().querySelectorAll('input[type="checkbox"]')];
  const rates = () => [...settingsArea().querySelectorAll('input[type="radio"]')];
  const slot = index => settingsArea().querySelector(`[aria-label="Слот ${index}"]`);
  const alignInSettings = node => {
    const area = settingsArea();
    area.scrollTop += node.getBoundingClientRect().top - area.getBoundingClientRect().top;
  };
  const shownIn = (node, region) => {
    const box = node.getBoundingClientRect();
    const area = region.getBoundingClientRect();
    return box.top >= area.top - 1 && box.bottom <= area.bottom + 1 && box.height >= 44;
  };
  const confirmation = () => document.querySelector(".game-saves dialog:modal");
  const settingGroups = () => [...settingsArea().querySelectorAll(".game-settings-group > legend")];
  check(settingGroups().map(node => node.textContent).join("|") === "Воспроизведение|Отображение" &&
    rates().length === 3 && rates()[1].checked && toggles().map(node => node.checked).join() === "false,true,false",
  "Настройки сгруппированы, показаны фактические начальные значения");
  click(rates()[0]);
  check(session.getSettings().speed === 0.5, "Выбор 0,5× меняет скорость");
  click(rates()[2]);
  toggles().forEach(click);
  await session.flush();
  check(session.getSettings().speed === 2 && session.getSettings().autoReplies &&
    !session.getSettings().blur && session.getSettings().showChoiceConsequences && !timer &&
    session.getStory() === start && persisted.has("profile"), "Все четыре параметра изменяются через UI и сохраняются в профиле");
  click(button("Домой"));
  session = await open(game, persisted);
  start = session.getStory();
  render(session);
  click(button("Настройки"));
  check(rates()[2].checked && toggles().map(node => node.checked).join() === "true,false,true",
    "Новая сессия восстанавливает все четыре параметра из своего хранилища");
  click(rates()[1]);
  toggles().forEach(click);
  await session.flush();
  await checkpoint("settings-top");
  await waitFor(() => document.querySelector('[aria-label="Сохранить в слот 1"]'));
  check([1, 2, 3].every(index => slot(index).dataset.state === "empty" && button(`Загрузить слот ${index}`).disabled),
    "Настройки показывают три пустых слота с доступным сохранением");
  click(button("Сохранить в слот 1"));
  await waitFor(() => document.querySelector('[aria-label="Загрузить слот 1"]:enabled'));
  check(slot(1).dataset.state === "saved" && slot(1).textContent.includes("День 1 · 09:00") &&
    slot(1).textContent.includes("chapter / attachments") && slot(1).querySelector('time[datetime]') &&
    !button("Загрузить слот 1").disabled && clock() === "09:00День 1", "Сохранённый слот показывает дату, главу, эпизод и сюжетное время");
  alignInSettings(settingsArea().querySelector(".game-saves h2"));
  await checkpoint("settings-slots");
  const savedSlot = persisted.get("slot-1");
  click(button("Сохранить в слот 1"));
  check(confirmation()?.textContent.includes("заменит снимок") && document.activeElement === button("Отмена"),
    "Перезапись требует подтверждения, исходный фокус на отмене");
  click(button("Отмена"));
  check(!confirmation() && persisted.get("slot-1") === savedSlot, "Отмена сохраняет прежний снимок");
  const writesBeforeOverwrite = writeCount;
  click(button("Сохранить в слот 1"));
  click(button("Подтвердить"));
  await waitFor(() => !button("Сохранить в слот 1").disabled);
  check(writeCount === writesBeforeOverwrite + 1 && slot(1).dataset.state === "saved",
    "Подтверждённая перезапись сохраняет снимок в тот же слот");
  failSlotWrite = true;
  click(button("Сохранить в слот 2"));
  await waitFor(() => settingsArea().querySelector(".game-saves [role=alert]"));
  failSlotWrite = false;
  check(slot(2).dataset.state === "empty" && !persisted.has("slot-2") &&
    settingsArea().querySelector(".game-saves [role=alert]").textContent.includes("Не удалось выполнить операцию"),
  "Ошибка записи видна в настройках и не занимает слот");
  settingsArea().scrollTop = settingsArea().scrollHeight;
  await frames();
  check(settingsArea().scrollTop > 0 && noHorizontalScroll(settingsArea()) && noHorizontalScroll(document.querySelector(".game-app")) &&
    shownIn(button("Новая игра"), settingsArea()) && shownIn(button("Загрузить слот 3"), settingsArea()) &&
    button("Домой").getBoundingClientRect().top >= systemBar().top &&
    document.querySelector(".game-clock").getBoundingClientRect().top >= 0 && clock() === "09:00День 1" && !timer,
  "Прокрутка настроек открывает последние действия, сохраняя часы, Домой и паузу");
  click(button("Новая игра"));
  check(confirmation()?.textContent.includes("автосохранение будет заменено"), "Новая игра требует подтверждения");
  click(button("Отмена"));
  click(button("Домой"));
  click(button("Контакты"));
  check(uses(avatar(".game-contacts article:first-child .game-avatar"), "media/bench.webp") &&
    uses(avatar(".game-contacts article:nth-child(2) .game-avatar"), "media/bridge.JPG") &&
    document.querySelectorAll(".game-contacts article").length === 2 &&
    !document.querySelector(".game-contacts").textContent.includes(longProfile) &&
    document.querySelectorAll(".game-contact-actions button").length === 1 &&
    noHorizontalScroll(document.querySelector(".game-contacts")) && !timer,
  "Контакты соблюдают авторский порядок, приоритет аватаров и скрывают недоступные связи");
  click(document.querySelector(".game-contact-actions button"));
  check(document.querySelector(".game-phone").dataset.screen === "chat" && timer,
    "Доступная ссылка контакта открывает сюжетный чат");
  click(button("Домой"));
  click(button("Локальная лента"));
  click(button("Профили"));
  button("Профили").focus();
  check(button("Профили").getAttribute("aria-pressed") === "true" && document.activeElement === button("Профили") &&
    (!button("Профили").matches(":focus-visible") || getComputedStyle(button("Профили")).outlineWidth === "2px"),
  "Выбранный раздел выделен и получает фокус");
  const catalog = [...document.querySelectorAll(".game-social .game-social-card")];
  check(catalog.length === 2 && fallback(catalog[0].querySelector(".game-avatar")) &&
    uses(catalog[1], "media/bench.webp"), "Псевдоним не раскрывает аватар персонажа, закрытый профиль скрыт");
  check(catalog[0].textContent.includes(longProfile) && noHorizontalScroll(catalog[0]) && socialLayout(),
    "Длинное имя помещается без горизонтальной прокрутки");
  check(session.getStory() === start && JSON.stringify(session.getGallery()) === JSON.stringify(gallery),
    "Показ аватаров не меняет историю и галерею");
  click(catalog[1]);
  check(socialArea().textContent.includes(longText) && !socialArea().querySelector(".game-social-post") &&
    socialLayout(), "Профиль до подписки показывает описание без публикаций");
  click(button("Подписаться"));
  const [textPost, photos] = socialArea().querySelectorAll(".game-social-post");
  check(socialArea().querySelector("[role=status]").textContent === "Вы подписаны" &&
    !textPost.querySelector(".game-social-media") && !socialArea().textContent.includes("Новый пост") &&
    photos.querySelector("time").dateTime === "09:00", "Подписка открывает опубликованные записи, текст без рамки медиа");
  const photoButtons = [...photos.querySelectorAll(".game-social-media button")];
  await Promise.all(photoButtons.map(node => node.querySelector("img").decode()));
  check(photoButtons.length === 2 && uses(photoButtons[0], "media/post-city.png") && uses(photoButtons[1], "media/post-coffee.png") &&
    photoButtons[0].querySelector(".game-media-blurred") && !photoButtons[1].querySelector(".game-media-blurred") &&
    getComputedStyle(photoButtons[0].querySelector("img")).objectFit === "contain" &&
    photoButtons[0].clientWidth > photos.clientWidth * 0.8 && socialLayout(),
  "Несколько вложений занимают ширину поста, идут по порядку и сохраняют пропорции и blur");
  const collection = JSON.stringify(session.getGallery());
  const cursor = session.getStory().cursor;
  const like = photos.querySelector(".game-social-like");
  click(like);
  check(like.getAttribute("aria-pressed") === "true" && like.textContent.includes("♥") &&
    !session.getStory().social.viewedPostIds.length, "Лайк в списке заметен и не подтверждает просмотр");
  click(photoButtons[0]);
  check(document.querySelector(".game-viewer .game-media-blurred") && !session.getStory().social.viewedPostIds.length &&
    session.getView().context.screen === "blocked", "Открытие фото сохраняет blur, паузу и отсутствие просмотра поста");
  click(button("Закрыть"));
  click(photoButtons[1]);
  check(uses(document.querySelector(".game-viewer"), "media/post-coffee.png"), "Второе вложение открывается отдельно");
  click(button("Закрыть"));
  click(button("Открыть публикацию: Тестовый пост"));
  const comments = [...document.querySelectorAll(".game-social-comments li")];
  check(comments.length === 2 && fallback(comments[0].querySelector(".game-avatar")) &&
    uses(comments[1], "media/bench.webp") && socialLayout() &&
    session.getStory().social.viewedPostIds.join(",") === "post", "Экран поста учитывает просмотр и только видимых авторов");
  click(button("Спасибо за запись"));
  check(commentsArea().querySelector(".game-social-comment-player").textContent.includes("Спасибо за запись") &&
    !commentsArea().querySelector("button"), "Одиночный комментарий выделяется, варианты после отправки скрыты");
  click(button("Назад"));
  check(socialArea().querySelector(".game-social-profile"), "Назад из записи возвращает в профиль");
  click(button(`Открыть публикацию: ${longText}`));
  check(socialArea().querySelector(".game-social-like").getAttribute("aria-pressed") === "true",
    "Лайк одинаково виден в отдельной записи");
  click(button("Спросить о снимках"));
  check(commentsArea().textContent.includes("Снимки сделаны утром") && !commentsArea().textContent.includes("Увидимся завтра") &&
    commentsArea().querySelectorAll("button").length === 2, "История показывает только текущие ответы и варианты");
  click(button("Домой"));
  click(button("Локальная лента"));
  click(button(`Открыть публикацию: ${longText}`));
  const choice = button(longComment);
  const feed = socialArea();
  const offset = choice.getBoundingClientRect().top - feed.getBoundingClientRect().top;
  feed.scrollTop += offset - (feed.clientHeight - choice.offsetHeight) / 2;
  await frames();
  const choiceBounds = choice.getBoundingClientRect();
  check(noHorizontalScroll(choice) && socialLayout() && choiceBounds.top >= socialArea().getBoundingClientRect().top &&
    choiceBounds.bottom <= systemBar().top && !timer && clock() === "09:00День 1",
  "Длинный вариант доступен после возврата, часы и основная история на паузе");
  click(choice);
  check(commentsArea().textContent.includes("Увидимся завтра") && !commentsArea().querySelector("button") &&
    session.getStory().cursor === cursor && JSON.stringify(session.getGallery()) === collection,
  "Локальный диалог завершается без новых открытий галереи и продвижения сюжетного курсора");
  click(button("Домой"));
  click(button("Сообщения"));
  const title = firstChat().querySelector(".game-chat-title");
  check(!preview() && !firstChat().querySelector("time") && title.scrollWidth > title.clientWidth &&
    title.textContent === game.chats[0].title && noHorizontalScroll(document.querySelector(".game-chat-list")),
  "Список сохраняет полное имя, визуально сокращает его и скрывает будущие реплики и время");
  check(fallback(avatar(".game-chat-list button:first-child .game-avatar")) &&
    uses(avatar(".game-chat-list button:nth-child(2) .game-avatar"), "media/bridge.JPG"), "Личный чат показывает собеседника, группа — серый круг");
  click(document.querySelector(".game-chat-list button:nth-child(2)"));
  check(uses(avatar("header .game-avatar"), "media/bridge.JPG"), "В заголовке личного чата аватар собеседника");
  click(button("К списку переписок"));
  click(document.querySelector(".game-chat-list button"));
  check(fallback(avatar("header .game-avatar")), "В заголовке группы серый круг");
  const stale = timer;
  click(button("Домой"));
  flushSync(stale);
  check(session.getView().context.screen === "home" && session.getChatHistory(chatId).length === 0 && !timer,
    "Домой останавливает доставку в чат, включая старый callback");
  click(button("Сообщения"));
  click(document.querySelector(".game-chat-list button"));
  const barBefore = systemBar();
  deliver(28);
  check(count() === 28 && bottom(), "Пакет доставок заканчивается внизу");
  checkEntrance(144, "Входящая реплика: короткий эффект или reduced motion");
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
  checkEntrance(144, "Исходящая реплика появляется тем же эффектом");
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
  const longBubble = region().querySelector("[data-chat-message]:last-child");
  const outgoingBubble = region().querySelector(".message--outgoing");
  if (fontSize || theme) {
    check(Math.abs(parseFloat(getComputedStyle(longBubble).fontSize) - (fontSize === "large" ? 19.2 : 16)) < .05 &&
      parseFloat(getComputedStyle(document.querySelector(".game-clock")).fontSize) === 16, "Масштабируется игровой текст, но не системные часы");
    check(document.querySelector(".game-phone").dataset.theme === (theme ?? "light") &&
      document.querySelector(".game-phone").dataset.fontSize === (fontSize ?? "standard"), "Восстановлены независимые настройки темы и шрифта");
    await checkpoint("long-chat");
  }
  check(longBubble.textContent.includes(longText) && noHorizontalScroll(region()) && noHorizontalScroll(longBubble) &&
    longBubble.getBoundingClientRect().left < outgoingBubble.getBoundingClientRect().left &&
    getComputedStyle(longBubble).backgroundColor !== getComputedStyle(outgoingBubble).backgroundColor,
  "Длинный URL переносится, входящие и исходящие различаются положением и цветом");
  region().scrollTop = 0;
  deliver();
  const photo = region().querySelector(`img[src="${pendingMedia.href}"]`);
  check(count() === 34 && bottom() && photo && !photo.complete, "Фото прокручивает чат ещё до загрузки");
  checkEntrance(144, "Вложение получает эффект без ожидания декодирования");
  // Exercise late layout even though production thumbnails reserve their height.
  photo.addEventListener("load", () => { photo.parentElement.style.height = "340px"; }, { once: true });
  await photo.decode();
  await frames();
  check(bottom(), "После увеличения высоты загруженного фото виден нижний край");
  const attachment = photo.closest("button");
  const photoBubble = attachment.closest("[data-chat-message]");
  check(photo.classList.contains("game-media-blurred") && getComputedStyle(photo).objectFit === "contain" &&
    photoBubble.textContent.includes("Подпись к фото") && photoBubble.querySelector("time").dateTime === "09:00",
  "Фото сохраняет пропорции, подпись, HH:mm и глобальное размытие");
  region().scrollTop = 60;
  click(attachment);
  const dialog = document.querySelector(".game-viewer");
  check(dialog.matches(":modal") && dialog.getBoundingClientRect().bottom >= systemBar().bottom &&
    session.getView().context.screen === "blocked" && dialog.querySelector(".game-media-blurred"),
  "Viewer закрывает системную зону, применяет размытие и ставит сюжет на паузу");
  check(dialog.textContent.includes("Подпись к фото"), "Подпись видна и в полноэкранном просмотре");
  await checkReveal(photo, "Чат");
  const storyBeforeClose = session.getStory();
  const collectionBeforeClose = JSON.stringify(session.getGallery());
  const writesBeforeClose = writeCount;
  click(button("Закрыть"));
  click(attachment);
  check(revealButton() && viewer().querySelector(".game-media-blurred"), "Повторное открытие фото восстанавливает blur");
  click(button("Закрыть"));
  await frames();
  check(region().scrollTop === 60 && count() === 34, "Viewer возвращает к прежней позиции, без доставки");
  await session.flush();
  check(!viewer() && session.getStory() === storyBeforeClose && writeCount === writesBeforeClose &&
    JSON.stringify(session.getGallery()) === collectionBeforeClose,
  "Закрытие просмотрщика сохраняет историю, коллекцию и файлы прохождения");
  deliver();
  check(region().scrollTop === 60 && count() === 34 &&
    photoBubble.querySelectorAll(".game-reaction").length === 1 &&
    photoBubble.querySelector(".game-reaction").textContent === "👍 Лев", "Одна реакция показана у исходной реплики без сдвига");
  click(button("К списку переписок"));
  check(preview()?.textContent === "Изображение · Подпись к фото" &&
    firstChat().querySelector("time").dateTime === "09:00", "Превью использует доставленные фото, подпись и время");
  click(firstChat());
  checkNoEntrance("Повторное открытие переписки не запускает анимаций истории");
  region().scrollTop = 60;
  deliver();
  checkNoEntrance("Удаление и изменение уже доставленной реплики не запускают эффект");
  check(region().scrollTop === 60 && count() === 34 && region().textContent.includes("Сообщение удалено"), "Удаление сохраняет позицию");
  click(button("Посмотреть удалённое сообщение"));
  check(document.querySelector(".game-viewer:modal")?.textContent.includes("Только для игрока") &&
    document.querySelector(".game-viewer .game-media-blurred"),
    "Мета-просмотр открывается поверх системной зоны");
  check(viewer().textContent.includes("Подпись к фото"), "Мета-просмотр сохраняет авторский текст");
  await checkReveal(null, "Мета-вложение");
  click(button("Закрыть"));
  check(!region().textContent.includes("Подпись к фото") && !region().querySelector(`img[src="${pendingMedia.href}"]`),
    "После раскрытия мета-вложения оригинал остаётся скрытым в чате");
  click(button("Посмотреть удалённое сообщение"));
  check(revealButton(), "Повторный мета-просмотр снова размыт");
  click(button("Закрыть"));
  click(button("Ускорить прочитанное"));
  deliver();
  check(region().scrollTop === 60 && count() === 34 && document.querySelector(".game-clock time").textContent === "09:01",
    "Смена времени сохраняет позицию");
  check(uses(avatar(".game-poll .game-avatar"), "media/clouds.jpeg"), "Опрос показывает аватар организатора");
  check(button("Ускорить прочитанное").disabled && !session.getView().accelerateRead,
    "Опрос выключает ускорение и ждёт голос");
  click(button("К списку переписок"));
  check(preview()?.textContent === "Сообщение удалено" && firstChat().querySelector("time").dateTime === "09:00" &&
    !firstChat().textContent.includes("Где встречаемся"), "Список скрывает оригинал и будущий опрос, оставляет прежнее время");
  click(firstChat());
  const replies = document.querySelector(".game-replies");
  const replyArea = replies.getBoundingClientRect();
  const park = button("Парк").getBoundingClientRect();
  check(region().getBoundingClientRect().bottom <= replyArea.top &&
    park.bottom <= replyArea.bottom && replyArea.bottom <= systemBar().top &&
    barBefore.top === systemBar().top, "Часы и нижняя зона стабильны, видимый ответ расположен под историей");
  replies.scrollTop = replies.scrollHeight;
  check(button("Кафе").getBoundingClientRect().bottom <= replyArea.bottom, "Последний вариант доступен при прокрутке ответов");
  replies.scrollTop = 0;
  click(button("Парк"));
  check(count() === 35 && bottom(), "Итоги опроса прокручивают историю как новая запись");
  const pollResults = [...region().querySelectorAll(".game-poll-result")];
  check(pollResults[0].textContent.includes("Ваш голос") && pollResults[0].textContent.includes("Победитель") &&
    pollResults.map(node => node.querySelector(".game-poll-tally strong").textContent).join(",") === "1,0",
  "Итоги различают голос игрока, победителя и вариант с нулём голосов");
  click(button("К списку переписок"));
  check(preview()?.textContent === "Голосование" && firstChat().querySelector("time").dateTime === "09:01",
    "Доставленный итог опроса имеет нейтральное превью и сюжетное время");
  click(firstChat());
  region().scrollTop = 0;
  deliver();
  const gif = region().querySelector('img[alt="GIF"]');
  check(count() === 36 && bottom() && gif, "Доставка GIF прокручивает чат");
  click(button("К списку переписок"));
  check(preview()?.textContent === "GIF", "Список показывает нейтральное превью GIF");
  click([...document.querySelectorAll(".game-chat-list button")].find(node => node.textContent.includes("Второй чат")));
  await gif.decode();
  await frames();
  check(count() === 0 && region().scrollTop === 0, "Загрузка GIF после смены чата не меняет чужую историю");
  click(button("К списку переписок"));
  click(document.querySelector(".game-chat-list button"));
  click(button("Ускорить прочитанное"));
  deliver(2);
  const notification = document.querySelector(".game-social-banner button");
  check(notification?.textContent.includes("Новая публикация") && session.getView().actionWait?.status === "required",
    "Публикация создаёт уведомление, пока обязательное действие ждёт в чате");
  check(button("Ускорить прочитанное").disabled && !session.getView().accelerateRead,
    "Обязательное внешнее действие выключает ускорение");
  click(button("Домой"));
  click(notification);
  check(document.querySelector("header h1").textContent === "Локальная лента" &&
    document.querySelector(".game-social").textContent.includes("Новый пост") &&
    session.getView().actionWait?.status === "required", "Уведомление с Домой открывает нужный пост и сохраняет ожидание");
  click(button("Назад"));
  check(document.querySelector('.game-social[aria-label="Лента"]'), "Назад из поста возвращает в его ленту");
  click(button("Домой"));
  click(button("Сообщения"));
  click(document.querySelector(".game-chat-list button"));
  click(button("Подписаться на @other"));
  check(document.querySelector("header h1").textContent === "Вторая лента" &&
    document.querySelector(".game-social-identity").textContent.includes("Другой автор"),
    "Обязательное действие ведёт к профилю во второй соцсети");
  click(button("Подписаться"));
  check(!timer, "Подписка не возобновляет доставку, пока открыт профиль");
  click(button("Домой"));
  click(button("Галерея"));
  const galleryGif = document.querySelector('.game-gallery img[alt="GIF"]');
  const galleryGroups = [...galleryArea().querySelectorAll("section")];
  const [photoTile, lockedTile] = [...galleryGroups[0].querySelectorAll("li")].map(node =>
    node.firstElementChild.getBoundingClientRect());
  check(galleryArea().textContent.includes("Открыто 2 / 3") && noHorizontalScroll(galleryArea()) &&
    galleryGroups.map(group => group.querySelector("h2")?.textContent ?? "").join("|") === "Прогулка|" &&
    galleryGroups[0].querySelector("li:first-child img")?.src === pendingMedia.href &&
    galleryGroups[0].querySelector("li:nth-child(2) .game-gallery-lock") &&
    galleryGroups[1].contains(galleryGif) && getComputedStyle(galleryGif).objectFit === "cover" &&
    galleryGif.classList.contains("game-media-blurred") && photoTile.top === lockedTile.top &&
    photoTile.right < lockedTile.left && Math.abs(photoTile.width - lockedTile.width) < 1 &&
    Math.abs(photoTile.height - lockedTile.height) < 1,
  "Галерея сохраняет авторскую группу, порядок, одинаковые размеры слотов и глобальный blur");
  await galleryGif.decode();
  await checkpoint("gallery");
  click(galleryGif.closest("button"));
  check(document.querySelector('.game-viewer img[alt="GIF"]') &&
    !session.getStory().social.viewedPostIds.includes("other_post"), "Просмотр GIF из галереи не отмечает публикацию");
  await viewer().querySelector("img").decode();
  await checkReveal(galleryGif, "Галерея");
  click(button("Закрыть"));
  click(galleryGif.closest("button"));
  check(revealButton(), "После повторного открытия GIF в галерее снова размыт");
  click(button("Закрыть"));
  click(button("Домой"));
  click(button("Сообщения"));
  click(firstChat());
  deliver();
  check(session.getView().actionWait?.status === "required" && !timer,
    "Ожидание обязательного поста сохраняется после подписки и открытия GIF в галерее");
  click(button("Домой"));
  click(button("Вторая лента"));
  check(socialArea().querySelectorAll(".game-social-post").length === 1 &&
    socialArea().querySelector(".game-social-like").getAttribute("aria-pressed") === "false" &&
    socialArea().textContent.includes("Запись второй сети") && !socialArea().textContent.includes("Тестовый пост") && socialLayout(),
  "Вторая сеть использует те же карточки с независимыми подписками и лайками");
  click(socialArea().querySelector(".game-social-media button"));
  check(document.querySelector('.game-viewer img[alt="GIF"]')?.getAttribute("src").endsWith("fountain.gif") &&
    !session.getStory().social.viewedPostIds.includes("other_post"), "Лента открывает исходный GIF без подтверждения просмотра");
  const socialGif = socialArea().querySelector(".game-social-media img");
  await checkReveal(socialGif, "Соцсеть");
  click(button("Закрыть"));
  flushSync(() => session.setSettings({ ...session.getSettings(), blur: false }));
  click(socialGif.closest("button"));
  check(!revealButton() && !viewer().querySelector(".game-media-blurred"), "При выключенном blur GIF виден сразу");
  click(button("Закрыть"));
  flushSync(() => session.setSettings({ ...session.getSettings(), blur: true }));
  click(button("Домой"));
  click(button("Сообщения"));
  click(firstChat());
  click(button("Открыть публикацию"));
  check(socialArea().textContent.includes("Запись второй сети") &&
    session.getStory().social.viewedPostIds.includes("other_post") &&
    session.getView().actionWait?.status === "satisfied" && !timer, "Только открытие обязательной записи удовлетворяет ожидание");
  click(socialArea().querySelector(".game-social-media button"));
  check(revealButton() && viewerFits(), "На странице публикации используется тот же просмотрщик с глобальным blur");
  click(button("Закрыть"));
  check(socialArea().textContent.includes("Запись второй сети") && session.getView().actionWait?.status === "satisfied",
    "Закрытие просмотрщика возвращает в ту же публикацию");
  click(button("Домой"));
  click(button("Сообщения"));
  click(firstChat());
  deliver(2);
  check(count() === 38 && bottom(), "Возврат в чат после обязательного действия продолжает историю");
  const choices = document.querySelector('[aria-label="Варианты ответа"]');
  check(choices && !choices.querySelector(".game-reply-hint") && !timer,
    "Несколько вариантов ждут ручного выбора, подсказки выключены");
  flushSync(() => session.setSettings({ ...session.getSettings(), showChoiceConsequences: true }));
  const longButton = choices.querySelector("button");
  check(longButton.textContent.trim() === longChoice + choiceHint && noHorizontalScroll(longButton) &&
    noHorizontalScroll(choices) && choices.getBoundingClientRect().bottom <= systemBar().top,
  "Длинный вариант и подсказка переносятся над системной кнопкой");
  click(longButton);
  const answer = region().querySelector("[data-chat-message]:last-child");
  check(count() === 39 && answer.textContent.includes(longChoice) && !answer.textContent.includes(choiceHint),
    "Подсказка не становится частью отправленной реплики");
  const rect = region().getBoundingClientRect();
  const point = { clientX: rect.left + 4, clientY: rect.top + 4, bubbles: true };
  const tapHistory = ({ wheel = false } = {}) => flushSync(() => {
    region().dispatchEvent(new PointerEvent("pointerdown", { ...point, isPrimary: true }));
    if (wheel) region().dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    region().dispatchEvent(new MouseEvent("click", point));
  });
  tapHistory({ wheel: true });
  check(count() === 39, "Прокрутка между нажатием и кликом не ускоряет доставку");
  tapHistory();
  check(count() === 40 && bottom(), "Тап по свободной области ускоряет ровно одну реплику");
  deliver();
  const deleted = region().querySelector("[data-chat-message]:last-child");
  check(deleted.querySelector(".game-deleted-message")?.textContent === "Сообщение удалено" &&
    !deleted.textContent.includes("Скрытый оригинал") && !deleted.querySelector(".game-media-frame img, .game-reveal") &&
    session.getMessageAttachment(chatId, "private") === undefined && count() === 40,
    "Удалённый оригинал недоступен без разрешения автора");

  deliver(2);
  click(button("Домой"));
  click(button("Контакты"));
  const contacts = document.querySelector(".game-contacts");
  const linkedProfile = contacts.querySelector(".game-contact-actions button:nth-child(2)");
  check(contacts.querySelectorAll("article").length === 3 && linkedProfile?.textContent.includes(longProfile) &&
    fallback(contacts.querySelector("article:last-child .game-avatar")) &&
    noHorizontalScroll(contacts) && [...contacts.querySelectorAll("article")].every(noHorizontalScroll) && !timer,
  "Сюжетное открытие добавляет контакт с серым аватаром и разрешённый профиль без переполнения");
  await checkpoint("contacts");
  click(linkedProfile);
  check(socialArea().querySelector(".game-social-identity").textContent.includes(longProfile) && !timer,
    "Раскрытая ссылка открывает правильный социальный профиль и сохраняет паузу");

  click(button("Домой"));
  click(button("Настройки"));
  await waitFor(() => document.querySelector('[aria-label="Загрузить слот 1"]:enabled'));
  click(button("Загрузить слот 1"));
  check(confirmation()?.textContent.includes("заменит текущее прохождение") &&
    fitsViewport(confirmation()) && fitsViewport(button("Подтвердить")) && hitsTarget(button("Подтвердить"), 0.5),
  "Подтверждение загрузки и его кнопка находятся в пределах экрана");
  click(button("Отмена"));
  check(!confirmation() && clock() === "09:01День 1", "Отмена загрузки сохраняет текущее время");
  click(button("Загрузить слот 1"));
  click(button("Подтвердить"));
  await waitFor(() => document.querySelector(".game-home"));
  check(homeTiles().length === 6 && clock() === "09:00День 1" && session.getChatHistory(chatId).length === 0,
    "Загрузка слота возвращает на Домой и восстанавливает часы и историю");
  click(button("Галерея"));
  click(galleryArea().querySelector('img[alt="GIF"]').closest("button"));
  check(revealButton(), "После загрузки слота глобальная коллекция доступна, локальное раскрытие сброшено");
  click(revealButton());
  click(button("Закрыть"));
  click(button("Домой"));
  click(button("Настройки"));
  click(button("Новая игра"));
  click(button("Подтвердить"));
  await waitFor(() => document.querySelector(".game-home"));
  click(button("Галерея"));
  click(galleryArea().querySelector('img[alt="GIF"]').closest("button"));
  check(revealButton() && session.getSettings().blur, "Новая игра сохраняет коллекцию и заново применяет глобальный blur");
  click(button("Закрыть"));
  click(button("Домой"));

  click(button("Сообщения"));
  click(document.querySelector(".game-chat-list button"));
  render(await open());
  check(count() === 0 && region().scrollTop === 0, "Замена сессии с открытым чатом");
  click(button("Домой"));
  const noContacts = { ...game, contacts: undefined };
  render(await open(noContacts), noContacts);
  check(!homeTiles().includes("Контакты"), "Домой скрывает Контакты без реестра");
  const emptyContacts = { ...game, contacts: [] };
  render(await open(emptyContacts), emptyContacts);
  click(button("Контакты"));
  check(document.querySelector(".game-contacts").textContent.includes("Пока нет доступных контактов"),
    "Настроенные пустые Контакты доступны с Домой");
  click(button("Домой"));
  const emptyGallery = { ...game, media: game.media.map(item => ({ ...item, collectible: false })) };
  render(await open(emptyGallery), emptyGallery);
  click(button("Галерея"));
  check(galleryArea().textContent.includes("Открыто 0 / 0") &&
    galleryArea().textContent.includes("В коллекции пока нет медиа") && !galleryArea().querySelector("button, li") &&
    noHorizontalScroll(galleryArea()), "Пустая коллекция показывает текст и счётчик без фиктивных слотов");
  result.dataset.status = "passed";
}

async function runChatPauses() {
  const base = new URL("./fixtures/game-v1/", document.baseURI);
  const initialChats = [chatId, "second"];
  const laterChat = "third";
  const inChat = (id, chat, minutes = 0) => message(id, { chat_id: chat, advance_minutes: minutes });
  const game = await loadValidatedGamePackage({
    async readText(path) {
      const response = await fetch(new URL(path, base));
      const file = await response.json();
      if (path === "game.json") {
        Object.assign(file, { start_date: "2021-12-31", start_time: "23:40", initial_chat_ids: initialChats });
      } else if (path === "chats.json") {
        const [first] = file;
        file.push({ ...first, id: "second", title: "Второй чат" }, { ...first, id: laterChat, title: "Новый чат" });
      } else if (path === "chapters/chapter_01/introduction.json") {
        file.commands = [
          inChat("first", chatId),
          inChat("second", "second"),
          inChat("short_a", chatId, 14),
          inChat("short_b", "second"),
          { id: "unlock", type: "unlock_chat", chat_id: laterChat },
          { id: "midnight", type: "advance_time", minutes: 10 },
          inChat("third", laterChat),
          inChat("next_day_a", chatId),
          inChat("next_day_b", "second", 6),
          { id: "answer", type: "choice", chat_id: chatId, advance_minutes: 9,
            options: [{ id: "yes", message_id: "accepted", text: "Да" }, { id: "no", message_id: "declined", text: "Нет" }] },
          { id: "ten_hours", type: "advance_time", minutes: 591 },
          inChat("ten_hours_later", "second"),
          { id: "delete", type: "delete_message", chat_id: "second", target_message_id: "ten_hours_later", sender_id: "mira" },
          inChat("days_later", chatId, 2880),
        ];
      }
      return JSON.stringify(file);
    },
  });
  let state = createInitialStoryState(game);
  while (state.status === "ready") {
    const command = getNextStoryCommand(game, state);
    const stepped = command.type === "choice" ? selectChoice(game, state, state.cursor, "yes") : stepStory(game, state, state.cursor);
    if (stepped.status !== "applied") throw new Error(`Не выполнен сценарный шаг ${command.id}`);
    state = stepped.state;
  }
  const savedAt = "2026-12-29T12:00:00Z";
  const files = new Map([["current", serializeSave(game, createCurrentSave(game, state, savedAt))]]);
  const repository = createSaveRepository({
    async read(address) { return files.get(address.slotId ?? address.kind) ?? null; },
    async write(address, contents) { files.set(address.slotId ?? address.kind, contents); },
    async listSlots() { return [...files.keys()].filter(key => key.startsWith("slot-")); },
  });
  const media = await prepareGameMedia(game, { find: () => undefined });
  const opened = await openPersistentSession(game, {
    media, repository, savedAt: () => savedAt, now: () => 0, schedule: () => () => {},
  });
  if (opened.status !== "ready") throw opened.error;
  flushSync(() => root.render(createElement(GamePhone, { game, session: opened.session, media })));
  const selectChat = (index) => click(document.querySelectorAll(".game-chat-list button")[index]);
  const timeline = () => [...region().querySelectorAll(".game-day, .game-pause, [data-chat-message]")]
    .map(node => node.querySelector("time")?.textContent ?? node.textContent);

  click(button("Сообщения"));
  selectChat(0);
  check(timeline().join("|") === "31.12.2021|23:40|23:54|01.01.2022|00:04|Прошло 15 минут|00:19|03.01.2022|Прошло 2 дня 9 часов 51 минута|10:10",
    "Первый чат пропускает 14 и 10 минут, показывает 15 минут и многодневную паузу после даты");
  click(button("К списку переписок"));
  selectChat(1);
  check(timeline().join("|") === "31.12.2021|23:40|23:54|01.01.2022|Прошло 16 минут|00:10|Прошло 10 часов|10:10" &&
    region().textContent.includes("Сообщение удалено"),
  "Второй чат показывает дату и 16 минут по своим timestamps и сохраняет паузу перед удалённой репликой");
  click(button("К списку переписок"));
  selectChat(2);
  check(timeline().join("|") === "01.01.2022|00:04", "Новый чат начинается с даты без паузы из другой переписки");
  click(button("К списку переписок"));
  selectChat(0);
  check(region().querySelectorAll(".game-pause").length === 2, "Повторный вход не добавляет разделители");
  await opened.session.saveSlot("slot-1");
  await opened.session.startNewStory();
  click(button("Домой"));
  click(button("Сообщения"));
  selectChat(0);
  check(timeline().length === 0, "После новой игры история не содержит старых дат и пауз");
  await opened.session.loadSlot("slot-1");
  await waitFor(() => region().querySelectorAll(".game-pause").length === 2);
  check(JSON.stringify(opened.session.getStory()) === JSON.stringify(state), "Загрузка возвращает прежние реплики, порядок и timestamps");
  result.dataset.status = "passed";
}

async function runChoiceSeries() {
  const option = (id, fields = {}) => ({ id, message_id: id, text: id, ...fields });
  const reply = (id, minutes, options = [option(id)]) =>
    ({ id, type: "choice", chat_id: chatId, advance_minutes: minutes, options });
  const game = await loadValidatedGamePackage({
    async readText(path) {
      const file = await (await fetch(new URL(path, fixture))).json();
      if (path === "game.json") {
        Object.assign(file, { start_date: "2021-12-31", start_time: "23:58" });
      } else if (path === "attachments.json") {
        file.commands = [
          message("photo", { media_id: "park_chat", text: "Фото" }),
          reply("first", 0, [option("first", { text: "Первый" })]),
          reply("second", 1),
          reply("midnight", 1),
          reply("fourth", 0),
          reply("after_pause", 15),
          reply("choose", 0, [option("yes", { consequence_hint: choiceHint }), option("no")]),
        ];
      }
      return JSON.stringify(file);
    },
  });
  const files = new Map();
  const timers = new Set();
  const repository = createSaveRepository({
    async read(address) { return files.get(address.slotId ?? address.kind) ?? null; },
    async write(address, contents) { files.set(address.slotId ?? address.kind, contents); },
    async listSlots() { return []; },
  });
  const media = await prepareGameMedia(game, {
    find: path => ({
      url: resourceUrl(path).href,
      readBytes: async () => new Uint8Array(await (await fetch(resourceUrl(path))).arrayBuffer()),
    }),
  });
  const opened = await openPersistentSession(game, {
    media, repository, savedAt: () => "2026-12-30T00:00:00Z", now: () => 0, defaultDelayMs: 0,
    schedule(delay, callback) {
      const tick = () => { timers.delete(tick); flushSync(callback); };
      tick.delayMs = delay;
      timers.add(tick);
      return () => timers.delete(tick);
    },
  });
  if (opened.status !== "ready") throw opened.error;
  const { session } = opened;
  await session.saveSlot("before-series");
  flushSync(() => root.render(createElement(GamePhone, { game, session, media })));
  const openChat = () => {
    click(button("Сообщения"));
    click(document.querySelector(".game-chat-list button"));
  };
  const panel = () => document.querySelector(".game-replies");
  openChat();
  [...timers][0]();
  const replies = () => count() - 1;
  check(replies() === 0 && timers.size === 0, "При выключенном автоответе серия ждёт первый тап");
  click(button("Первый"));
  check(replies() === 1 && !panel() && timers.size === 1, "Первый тап показывает одну реплику и убирает кнопку продолжения");

  const [viewerCancelled] = timers;
  click(region().querySelector(".game-media-button"));
  viewerCancelled();
  check(viewer() && replies() === 1 && timers.size === 0, "Просмотрщик медиа отменяет ожидающую реплику");
  click(button("Закрыть"));
  check(!viewer() && !panel() && timers.size === 1, "Закрытие просмотрщика возобновляет серию");
  const [cancelled] = timers;
  click(button("Домой"));
  cancelled();
  check(session.getStory().messages.length === 2 && timers.size === 0, "Выход из чата отменяет продолжение");
  await session.saveSlot("slot-1");
  await session.loadSlot("slot-1");
  openChat();
  checkNoEntrance("Загрузка слота не анимирует старую историю");
  check(!panel() && timers.size === 1, "Загрузка внутри серии возобновляет продолжение при входе в чат");
  [...timers][0]();
  check(replies() === 2 && timers.size === 0 && button("midnight"), "На полуночи снова требуется ручной выбор");
  click(button("midnight"));
  check(replies() === 3 && !panel() && timers.size === 1, "После полуночи начинается следующий фрагмент");
  [...timers][0]();
  check(replies() === 4 && timers.size === 0 && button("after_pause"), "Пауза 15 минут требует отдельного ответа");
  click(button("after_pause"));
  check(replies() === 5 && [...region().querySelectorAll(".game-day, .game-pause")].map(node => node.textContent).join("|") ===
    "31.12.2021|01.01.2022|Прошло 15 минут", "Отдельные пузыри сохраняют обе даты и разделитель паузы");
  flushSync(() => session.setSettings({ ...session.getSettings(), autoReplies: true, showChoiceConsequences: true }));
  click(region());
  check(replies() === 5 && timers.size === 0 && panel().querySelectorAll("button").length === 2 &&
    panel().querySelector(".game-reply-hint")?.textContent === choiceHint,
    "Несколько вариантов и подсказка видны при включённом автоответе и клике по истории");
  click(button("no"));
  check(replies() === 6, "Многовариантный выбор отправляется только по своей кнопке");

  session.setSettings({ ...session.getSettings(), autoReplies: false });
  await session.loadSlot("before-series");
  click(button("Домой"));
  openChat();
  const toggle = button("Ускорить прочитанное");
  const pressed = () => toggle.getAttribute("aria-pressed") === "true";
  check(!pressed() && !toggle.disabled, "После загрузки ускорение доступно и выключено");
  click(toggle);
  check(pressed(), "Кнопка показывает включённое ускорение");
  check([...timers][0].delayMs === 100, "Прочитанное вложение ждёт 100 мс");
  [...timers][0]();
  check(count() === 1 && !panel() && timers.size === 1, "Прочитанный одиночный ответ ждёт автоматический тик");
  checkEntrance(80, "Ускоренная прочитанная реплика получает эффект 80 мс");
  check([...timers][0].delayMs === 100, "Прочитанный одиночный ответ ждёт 100 мс");
  click(toggle);
  check(!pressed() && button("Первый") && timers.size === 0, "Отключение возвращает кнопку ручного ответа");
  click(toggle);
  const [fastCancelled] = timers;
  click(region().querySelector(".game-media-button"));
  fastCancelled();
  check(viewer() && count() === 1 && timers.size === 0, "Просмотрщик отменяет быстрый ответ");
  click(button("Закрыть"));
  check(!pressed() && button("Первый") && timers.size === 0, "После просмотра ускорение нужно включить явно");
  click(toggle);
  const delays = [];
  for (let i = 0; i < 5; i++) { const next = [...timers][0]; delays.push(next.delayMs); next(); }
  check(delays.every(delay => delay === 100), "Каждый из пяти повторных ответов имеет собственный интервал 100 мс");
  checkEntrance(80, "Последний ускоренный ответ сохраняет быстрый эффект при остановке режима");
  check(!pressed() && toggle.disabled && replies() === 5 && timers.size === 0 &&
    panel().querySelectorAll("button").length === 2, "Ускорение сохраняет отдельные ответы и останавливается перед выбором");
  check(!session.isMessageRead("yes") && session.isMessageRead("no"), "Отмечен только ранее выбранный вариант");
  result.dataset.status = "passed";
}

async function runMessageConditions() {
  const base = new URL("./fixtures/game-v1-transfers/", document.baseURI);
  const game = await loadValidatedGamePackage({
    async readText(path) {
      const file = await (await fetch(new URL(path === "start.json" ? "conditional-scene.json" : path, base))).json();
      if (path === "game.json") {
        file.chapters = [{ id: "evening", episodes: [file.chapters[0].episodes[0]] }];
      }
      return JSON.stringify(file);
    },
  });
  const media = await prepareGameMedia(game, {
    find: path => ({
      url: new URL(path, base).href,
      readBytes: async () => new Uint8Array(await (await fetch(new URL(path, base))).arrayBuffer()),
    }),
  });
  const chatAt = index => document.querySelectorAll(".game-chat-list button")[index];
  const panel = () => document.querySelector(".game-replies");
  const historyTap = () => {
    const bounds = region().getBoundingClientRect();
    const point = { bubbles: true, clientX: bounds.left + 5, clientY: bounds.top + 5 };
    flushSync(() => {
      region().dispatchEvent(new PointerEvent("pointerdown", { ...point, isPrimary: true }));
      region().dispatchEvent(new MouseEvent("click", point));
    });
  };

  for (const agree of [true, false]) {
    const files = new Map();
    const timers = new Map();
    let time = 0;
    const repository = createSaveRepository({
      async read(address) { return files.get(address.slotId ?? address.kind) ?? null; },
      async write(address, contents) { files.set(address.slotId ?? address.kind, contents); },
      async listSlots() { return []; },
    });
    const opened = await openPersistentSession(game, {
      media, repository, savedAt: () => "2026-12-30T00:00:00Z", now: () => time,
      schedule(delay, callback) {
        const tick = () => { timers.delete(tick); flushSync(callback); };
        timers.set(tick, delay);
        return () => timers.delete(tick);
      },
    });
    if (opened.status !== "ready") throw opened.error;
    const { session } = opened;
    const tick = delay => {
      const [[callback, scheduled]] = timers;
      if (timers.size !== 1 || scheduled !== delay) throw new Error(`Ожидался один таймер на ${delay} мс`);
      time += delay;
      callback();
    };
    flushSync(() => root.render(createElement(GamePhone, { game, session, media })));
    click(button("Сообщения"));
    tick(0);
    check(timers.size === 0 && chatAt(0) && !chatAt(1), "Первая ложная реплика пропускается из списка, чужой чат закрыт");
    click(chatAt(0));
    historyTap();
    check(count() === 1 && panel().querySelectorAll("button").length === 2, "Тап ускоряет входящую реплику и оставляет выбор ручным");
    click(button(agree ? "Договорились" : "Давай обсудим"));
    tick(0); // unlock walk
    if (agree) {
      check(timers.size === 0 && panel().textContent.includes("Маршрут прогулки"), "Истинное условие предлагает перейти в целевой чат");
      click(button("Продолжить в чате «Маршрут прогулки»"));
      const [stale] = timers.keys();
      click(button("Домой"));
      stale();
      check(!session.getStory().messages.some(message => message.message_id === "greet_agreed"),
        "Домой отменяет таймер условного вложения");
      click(button("Сообщения"));
      click(chatAt(1));
      tick(450);
      check(count() === 1 && region().querySelector(".game-media-button") && !panel(),
        "Доставлено вложение, для ложной альтернативы кнопка перехода отсутствует");
      const [paused] = timers.keys();
      click(region().querySelector(".game-media-button"));
      paused();
      check(viewer() && session.getStory().cursor.commandId === "greet_undecided", "Просмотрщик ставит ложный шаг на паузу");
      click(button("Закрыть"));
      tick(0);
      click(button("Продолжить в чате «Прогулка»"));
    } else {
      historyTap();
      check(!panel() && session.getStory().cursor.commandId === "greet_agreed",
        "Ложное вложение в другом чате не показывает переход и не ускоряется тапом");
      tick(0);
      tick(350);
      check(region().textContent.includes("Тогда сначала обсудим маршрут") && !region().querySelector(".game-media-button"),
        "Альтернативная реплика доставлена в текущий чат без вложения");
    }
    tick(0); // numeric
    tick(0); // string
    tick(0); // later
    tick(0); // common
    tick(0); // last skip
    tick(0); // finish
    const history = region().textContent;
    check(history.includes("До встречи!") && history.includes(agree ? "короткую тропинку" : "удобный ориентир") &&
      !history.includes(agree ? "удобный ориентир" : "короткую тропинку") &&
      session.getCollection().openedMediaIds.length === Number(agree) && session.getStory().status === "story-completed",
      "Общая сцена и финал сохраняют только реплики и вложения фактического маршрута");
    flushSync(() => root.render(null));
  }
  result.dataset.status = "passed";
}

const params = new URLSearchParams(location.search);
const runTest = params.has("message-conditions") ? runMessageConditions
  : params.has("choice-series") ? runChoiceSeries : params.has("chat-pauses") ? runChatPauses : run;
runTest().catch(error => {
  result.dataset.status = "failed";
  result.textContent += `\n✗ ${error}\n${error.stack ?? ""}`;
  if (error instanceof GamePackageValidationError) {
    result.textContent += "\n" + error.errors.map(({ message }) => message).join("\n");
  }
});
