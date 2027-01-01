import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { GamePhone } from "../src/GamePhone.tsx";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
const fixture=new URL("../game-cycle-acceptance/",document.baseURI);
const result=document.querySelector("#result");
function check(value,label){if(!value)throw Error(label);result.textContent+="\n✓ "+label;}
const frames=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
function button(label){return [...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")===label||b.textContent.trim()===label);}
function click(b){if(!b||b.disabled)throw Error("Unavailable: "+b?.textContent);flushSync(()=>b.click());}
function select(field,value){flushSync(()=>{field.value=value;field.dispatchEvent(new Event("change",{bubbles:true}));});}
function name(value){const f=document.querySelector("#player-name");flushSync(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(f,value);f.dispatchEvent(new Event("input",{bubbles:true}));});}
async function run(){
 const game=await loadValidatedGamePackage({readText:async path=>(await fetch(new URL(path,fixture))).text()});
 const media=await prepareGameMedia(game,{find:path=>({url:new URL(path,fixture).href,readBytes:async()=>new Uint8Array(await(await fetch(new URL(path,fixture))).arrayBuffer())})});
 const saves=new Map(),timers=new Map();let now=0;
 const repository=createSaveRepository({read:async a=>saves.get(JSON.stringify(a))??null,write:async(a,j)=>saves.set(JSON.stringify(a),j),listSlots:async id=>[...saves.keys()].map(JSON.parse).filter(a=>a.gameId===id&&a.kind==="slot").map(a=>a.slotId),resetProgress:async(id,p,c)=>{for(const key of [...saves.keys()])if(JSON.parse(key).gameId===id)saves.delete(key);saves.set(JSON.stringify({gameId:id,kind:"profile"}),p);saves.set(JSON.stringify({gameId:id,kind:"current"}),c);}});
 const opened=await openPersistentSession(game,{media,repository,now:()=>now,schedule(delay,callback){timers.set(callback,now+delay);return()=>timers.delete(callback);},savedAt:()=> "2027-01-01T00:00:00Z"});
 if(opened.status!=="ready")throw opened.error;const session=opened.session;
 async function settle(){await frames();await session.flush();await frames();}
 function tick(){now+=1000;flushSync(()=>{for(const [cb,due] of [...timers])if(due<=now&&timers.delete(cb))cb();});}
 async function ticks(n){for(let i=0;i<n;i++){tick();await frames();}}
 flushSync(()=>createRoot(document.querySelector("#root")).render(createElement(GamePhone,{game,media,session})));await frames();
 name("Тест");click(button("Начать игру"));await settle();check(session.getPlayerName()==="Тест","name selected");
 click(button("Настройки"));await frames();select(document.querySelector("#story-start-point"),"agreed");click(button("Начать с точки"));await frames();name("Тест");click(button("Подтвердить"));await settle();
 check(session.getStory().startPointId==="agreed"&&session.getStory().variables.agreed===true,"named entry changes baseline");
 const dot=label=>!!button(label)?.querySelector(".game-app-unread");
 async function subscribe(label){click(button(label));await frames();click(button("Профили"));await frames();click(document.querySelector(".game-social-profile-row"));await frames();click(button("Подписаться"));await frames();click(button("Домой"));await frames();}
 await subscribe("Первая");await subscribe("Вторая");check(dot("Первая")&&dot("Вторая"),"both independent social indicators");
 click(button("Первая"));await frames();click(button("Открыть публикацию: Куда пойдём?"));await frames();click(button("Парк"));await frames();
 check(session.getStory().social.pollVotes.length===1,"first vote");click(button("Домой"));await frames();check(!dot("Первая")&&dot("Вторая"),"only other indicator remains");
 click(button("Вторая"));await frames();click(button("Открыть публикацию: Что выберем?"));await frames();click(button("Чай"));await frames();click(button("Домой"));await frames();check(session.getStory().social.pollVotes.length===2&&!dot("Первая")&&!dot("Вторая"),"second independent vote and dots clear");
 click(button("Сообщения"));await frames();click([...document.querySelectorAll(".game-chat-list button")].find(b=>b.textContent.includes("Проверка")));await frames();await ticks(10);
 check(document.querySelector(".game-chat-history").textContent.includes("Привет, Тест!"),"name substituted in conversation");
 check(document.querySelector(".game-chat-history").textContent.includes("Состояние: согласовано"),"entry baseline in real conversation");
 check(!!document.querySelector(".game-forwarded"),"forwarded block visible");
 check(session.getCollection().openedMediaIds.includes("park"),"photo collected");
 click(document.querySelector(".game-chat-history button.game-media-button"));await frames();click(button("Установить как обои"));await frames();
 click(button("Домой"));await frames();check(!!document.querySelector(".game-wallpaper-layer"),"home wallpaper visible");
 click(button("Настройки"));await frames();select(document.querySelector('select[aria-label="Язык"]'),"en");await frames();click(button("Home"));await frames();click(button("Messages"));await frames();click([...document.querySelectorAll(".game-chat-list button")].find(b=>b.textContent.includes("Check")));await frames();
 check(document.querySelector(".game-chat-history").textContent.includes("Hello, Тест!")&&document.querySelector(".game-forwarded").textContent.includes("Good day!"),"existing messages and forwarded text translated");
 click(button("Poll check complete"));await frames();await ticks(8);click(button("Home"));await frames();check(!dot("First")&&dot("Second"),"first poll condition publishes in second network");
 click(button("Second"));await frames();click(button("Open post: Result: park"));await frames();click(button("Home"));await frames();check(!dot("Second"),"follow-up viewed");
 click(button("Settings"));await frames();select(document.querySelector("#story-start-point"),"discuss");click(button("Start from point"));await frames();click(button("Confirm"));await settle();
 check(session.getStory().startPointId==="discuss"&&session.getStory().variables.agreed===false&&session.getHomeWallpaper()?.id==="park","second baseline and independent wallpaper");
 result.dataset.status="passed";
}
run().catch(e=>{result.dataset.status="failed";result.textContent+="\n"+e.stack;console.error(e);});
