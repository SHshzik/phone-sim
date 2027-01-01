import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { GamePhone } from "../src/GamePhone.tsx";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";

const withLocale=location.search.includes("locale");
const root = new URL("./fixtures/game-v1/", document.baseURI);
const result = document.querySelector("#result");
const check = (condition, label) => { if (!condition) throw new Error(label); result.textContent += "\n✓ " + label; };
const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
function button(label) { return [...document.querySelectorAll("button")].find(node => node.getAttribute("aria-label") === label || node.textContent.trim() === label); }
function click(target) { if (!target || target.disabled) throw new Error("Missing button"); flushSync(() => target.click()); }
async function run() {
  const poll = { question: "Куда пойдём?", options: [{ id: "park", text: "Парк", npc_votes: 1 }, { id: "cafe", text: "Кафе", npc_votes: 2 }] };
  const registry = { apps: [{ id: "first", display_name: "Первая" }, { id: "second", display_name: "Вторая" }],
    profiles: [{ id: "author", app_id: "first", handle: "mira", display_name: "Мира", initially_available: true },
      { id: "other", app_id: "second", handle: "friend", display_name: "Друг", initially_available: true }],
    posts: [{ id: "one", profile_id: "author", initially_published: true, media_ids: [], poll },
      { id: "two", profile_id: "author", initially_published: true, media_ids: [], poll: { ...poll, question: "Что выберем?" } },
      { id: "later", profile_id: "other", initially_published: false, media_ids: [], text: "Увидимся в парке" }] };
  const game = await loadValidatedGamePackage({ async readText(path) {
    if (path === "game.json") {
      const manifest = await (await fetch(new URL(path, root))).json();
      manifest.files.social = "social.json";
      if(withLocale) manifest.translations=[{language:"en",file:"locale/en.json"}];
      manifest.chapters[0].episodes.push({ id: "park", file: "park.json" }, { id: "cafe", file: "cafe.json" });
      return JSON.stringify(manifest);
    }
    const files = {
      "social.json": registry,
      "locale/en.json":{"app/first/display_name":"First","profile/author/display_name":"Mira","post/one/poll/question":"Where shall we go?","post/one/poll/park/text":"Park"},
      "chapters/chapter_01/introduction.json": { id: "introduction", commands: [
        { id: "intro", type: "message", message_id: "intro", chat_id: "park_chat", sender_id: "mira", text: "Привет!" },
        { id: "branch", type: "branch", condition: { type: "local_poll_selected", app_id: "first", post_id: "one", option_id: "park" }, then_episode_id: "park", else_episode_id: "cafe" }
      ] },
      "park.json": { id: "park", commands: [{ id: "publish", type: "publish_social_post", app_id: "second", post_id: "later" }, { id: "finish", type: "end_story" }] },
      "cafe.json": { id: "cafe", commands: [{ id: "finish", type: "end_story" }] },
    };
    return Object.hasOwn(files, path) ? JSON.stringify(files[path]) : (await fetch(new URL(path, root))).text();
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
  if(location.search.includes("themes")) {
    const main = document.querySelector(".game-phone");
    const original = JSON.stringify(session.getStory());
    check(main.dataset.theme === "light", "Default light theme");
    click(button("Настройки")); await frames();
    const selectTheme = document.querySelector('select[aria-label="Тема"]');
    flushSync(()=>{selectTheme.value="dark";selectTheme.dispatchEvent(new Event("change",{bubbles:true}));});
    await frames(); await session.flush();
    check(main.dataset.theme === "dark" && getComputedStyle(main).colorScheme === "dark", "Dark theme immediately applies");
    if (location.search.includes("font")) {
      const size=document.querySelector('select[aria-label="Размер текста"]');
      flushSync(()=>{size.value="large";size.dispatchEvent(new Event("change",{bubbles:true}));});
      await frames(); await session.flush();
      check(main.dataset.fontSize === "large" && session.getSettings().fontSize === "large", "Large font selected and persisted");
    }
    check(JSON.stringify(session.getStory()) === original && session.getSettings().theme === "dark", "Theme persists independently of story");
    click(button("Домой")); await frames();
    check(main.dataset.theme === "dark" && getComputedStyle(main).backgroundImage.includes("home-wallpaper"), "Wallpaper retained");
  }
  const dot = label => !!button(label)?.querySelector(".game-app-unread");
  check(!dot("Первая") && !dot("Вторая") && !dot("Сообщения"), "No unread inaccessible publications");
  click(button("Вторая")); await frames(); click(button("Профили")); await frames();
  click(document.querySelector(".game-social-profile-row")); await frames(); click(button("Подписаться")); await frames();
  click(button("Домой")); await frames();
  check(!dot("Вторая"), "Future post does not create indicator");
  click(button("Первая")); await frames(); click(button("Профили")); await frames();
  click(document.querySelector(".game-social-profile-row")); await frames(); click(button("Подписаться")); await frames();
  click(button("Домой")); await frames();
  check(dot("Первая") && !dot("Вторая") && !dot("Сообщения"), "Only subscribed first app has dot");
  click(button("Первая")); await frames();
  click(button("Открыть публикацию: Куда пойдём?")); await frames();
  check(document.querySelectorAll(".game-social-poll-options button").length === 2, "Two authored poll options");
  if(location.search.includes("font")) check(Math.abs(parseFloat(getComputedStyle(document.querySelector(".game-social-poll-options button")).fontSize)-19.2)<.05,"Authored social poll text scales by 20 percent");
  check(!document.querySelector(".game-social-poll-results"), "Results hidden before vote");
  const original = session.getStory().cursor;
  click(button("Парк")); await frames(); tick(2000); await frames();
  check(document.querySelector(".game-social-poll-results [data-selected=true]").textContent.includes("Ваш голос"), "Vote result shows selected option");
  check(document.querySelectorAll(".game-social-poll-results progress")[0].value === 2, "Authored votes plus player");
  check(!document.querySelector(".game-social-poll-options"), "Second vote not offered");
  check(session.getStory().cursor.commandId === original.commandId, "No main advancement in social");
  click(button("Домой")); await frames();
  check(dot("Первая"), "Unread second publication retains indicator");
  click(button("Первая")); await frames(); click(button("Открыть публикацию: Что выберем?")); await frames();
  click(button("Кафе")); await frames();
  check(session.getStory().social.pollVotes.length === 2, "Separate independent second poll");
  click(button("Домой")); await frames();
  check(!dot("Первая") && !dot("Вторая"), "Viewed all publications clears dots");
  await session.saveSlot("slot-1"); await session.flush();
  click(button("Настройки")); await frames();
  click(button("Загрузить слот 1")); click(button("Подтвердить")); await frames(); await session.flush(); await frames();
  check(session.getStory().social.pollVotes.length === 2, "Both votes survive slot reload");
  check(!dot("Первая") && !dot("Вторая"), "Restored viewed facts retain cleared dots");
  click(button("Первая")); await frames(); click(button("Открыть публикацию: Куда пойдём?")); await frames();
  check(document.querySelector(".game-social-poll-results"), "Restored visible result");
  click(button("Домой")); await frames(); click(button("Сообщения")); await frames(); click(document.querySelector(".game-chat-list button")); await frames();
  for(let i=0;i<5;i++){tick(1000);await frames();}
  check(session.getStory().social.publications.some(p => p.postId === "later"), "Conditional subsequent publication");
  click(button("Домой")); await frames();
  check(!dot("Первая") && dot("Вторая"), "New post only in second network");
  click(button("Вторая")); await frames(); click(button("Открыть публикацию: Увидимся в парке")); await frames();
  click(button("Домой")); await frames();
  check(!dot("Вторая"), "Opening second network post clears its dot");
  if(withLocale){
    const canonical=JSON.stringify(session.getStory());
    click(button("Настройки")); await frames();
    const locale=document.querySelector('select[aria-label="Язык"]');
    flushSync(()=>{locale.value="en";locale.dispatchEvent(new Event("change",{bubbles:true}));});
    await frames(); click(button("Home")); await frames();
    check(JSON.stringify(session.getStory())===canonical,"Locale switch preserves social state");
    click(button("First")); await frames(); click(button("Open post: Where shall we go?")); await frames();
    check(document.querySelector(".game-social-poll-results [data-selected=true]").textContent.includes("Park"),"Prior social result translated");
    check(document.querySelector(".game-social-poll-results [data-selected=true]").textContent.includes("Your vote"),"Localized system vote status");
  }
  if(location.search.includes("themes")) {
    click(button(withLocale ? "Home" : "Домой")); await frames();
    click(button(withLocale ? "Settings" : "Настройки")); await frames();
    const selectTheme = document.querySelector(`select[aria-label="${withLocale ? "Theme" : "Тема"}"]`);
    flushSync(()=>{selectTheme.value="compact";selectTheme.dispatchEvent(new Event("change",{bubbles:true}));});
    await frames(); await session.flush();
    check(document.querySelector(".game-phone").dataset.theme === "compact", "Compact theme selectable after full social and chat navigation");
  }
  result.dataset.done = "true";
}
run().catch(error => { result.textContent += "\nFAIL " + error.stack; result.dataset.done = "true"; });
