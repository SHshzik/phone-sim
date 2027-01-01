import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { GamePhone } from "../src/GamePhone.tsx";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
const fixture = new URL("./fixtures/game-v1-media/", document.baseURI);
const result = document.querySelector("#result");
function check(value, label) { if (!value) throw Error(label); result.textContent += "\n✓ " + label; }
const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
function button(label) { return [...document.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === label || b.textContent.trim() === label); }
function click(b) { if (!b || b.disabled) throw Error("Unavailable: " + b?.textContent); flushSync(() => b.click()); }
async function run() {
  const game = await loadValidatedGamePackage({async readText(path) {
    const data = await (await fetch(new URL(path, fixture))).json();
    if (path === "game.json") data.initial_chat_ids = ["park_chat", "aux"];
    if (path === "chats.json") data.push({id:"aux",title:"Вторая",member_ids:["player","mira"]},{id:"locked",title:"Закрытая",member_ids:["player","mira"]});
    if (path === "media.json") data.find(m => m.id === "park_chat").nsfw = true;
    return JSON.stringify(data);
  }});
  const media = await prepareGameMedia(game, {find: path => ({url:new URL(path,fixture).href,readBytes:async()=>new Uint8Array(await (await fetch(new URL(path,fixture))).arrayBuffer())})});
  const saves = new Map(), timers = new Map(); let now=0;
  const repository = createSaveRepository({read:async a=>saves.get(JSON.stringify(a))??null,write:async(a,j)=>saves.set(JSON.stringify(a),j),listSlots:async()=>[]});
  const opened = await openPersistentSession(game,{media,repository,now:()=>now,schedule(delay,callback){timers.set(callback,now+delay);return()=>timers.delete(callback);},savedAt:()=> "2027-01-01T00:00:00Z"});
  if (opened.status !== "ready") throw opened.error;
  const session=opened.session, params=new URLSearchParams(location.search);
  session.setSettings({...session.getSettings(),theme:params.get("theme")??"light",fontSize:params.get("font")??"standard"});
  const root=createRoot(document.querySelector("#root")); flushSync(()=>root.render(createElement(GamePhone,{game,media,session})));
  await frames();
  check(!document.querySelector(".game-wallpaper-layer"),"default wallpaper");
  click(button("Сообщения")); await frames(); click(document.querySelector(".game-chat-list button")); await frames();
  flushSync(()=>session.accelerate(session.getStory().cursor)); await frames(); flushSync(()=>session.accelerate(session.getStory().cursor)); await frames();
  const before=JSON.stringify(session.getStory());
  click(document.querySelector(".game-chat-history button.game-media-button")); await frames();
  check(!!button("Установить как обои"),"viewer offers received static image");
  click(button("Снять размытие")); await frames();
  click(button("Установить как обои")); await frames();
  check(JSON.stringify(session.getStory())===before,"wallpaper does not change story");
  click(button("Домой"));await frames();
  const wallpaper=document.querySelector(".game-wallpaper-layer img");
  check(wallpaper?.classList.contains("game-wallpaper-blurred"),"viewer reveal does not leak to wallpaper");
  check(getComputedStyle(wallpaper).objectFit==="cover"&&getComputedStyle(wallpaper.parentElement).pointerEvents==="none","cover decorative layer");
  click(button("Настройки")); await frames(); click(button("Сбросить обои главного экрана"));await frames();
  click(button("Домой")); await frames();
  check(!document.querySelector(".game-wallpaper-layer"),"reset returns default");
  if (params.get("chat") === "yes") {
    function selectChat(id) {
      const field=document.querySelector('select[aria-label="Выберите переписку"]');
      flushSync(()=>{field.value=id;field.dispatchEvent(new Event("change",{bubbles:true}));});
      click(button("Установить фон переписки"));
    }
    function openGalleryPhoto() {
      click(button("Галерея"));
      click(document.querySelector(".game-gallery-grid button.game-media-button"));
    }
    openGalleryPhoto();await frames();
    const available=[...document.querySelectorAll('select[aria-label="Выберите переписку"] option')].map(o=>o.value);
    check(available.includes("park_chat")&&available.includes("aux")&&!available.includes("locked"),"only available chats offered");
    selectChat("park_chat");await frames();click(button("Домой"));await frames();openGalleryPhoto();await frames();selectChat("aux");await frames();
    click(button("Домой"));await frames();click(button("Сообщения"));await frames();
    click([...document.querySelectorAll(".game-chat-list button")].find(b=>b.textContent.includes("Мира")));await frames();
    check(!!document.querySelector(".game-chat-wallpaper-shell .game-wallpaper-layer .game-wallpaper-blurred"),"chat wallpaper masked and behind messages");
    click(button("Настройки переписки"));await frames();click(button("Сбросить фон переписки"));await frames();
    check(!document.querySelector(".game-chat-wallpaper-shell .game-wallpaper-layer")&&session.getChatWallpaper("aux")?.id==="park_chat","chat reset independent");
    click(button("К списку переписок"));await frames();
    click([...document.querySelectorAll(".game-chat-list button")].find(b=>b.textContent.includes("Вторая")));await frames();
    check(!!document.querySelector(".game-chat-wallpaper-shell .game-wallpaper-layer"),"other chat retains wallpaper");
    check(JSON.stringify(session.getStory())===before,"chat wallpapers never advance story");
  }
  result.dataset.status="passed";
}
run().catch(e=>{result.dataset.status="failed";result.textContent += "\n"+e.stack;console.error(e);});
