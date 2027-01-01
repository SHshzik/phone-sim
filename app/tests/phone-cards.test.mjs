import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "vite";
import { getContactView } from "../src/contact-view.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import {
  createInitialStoryState, getPendingPoll, getPollResults, selectPollOption, stepStory,
} from "../src/story-execution.ts";

const outDir = await mkdtemp("node_modules/.phone-cards-");
after(() => rm(outDir, { recursive: true, force: true }));
await build({
  logLevel: "error",
  build: { ssr: "src/PhoneCards.tsx", outDir, rollupOptions: { output: { entryFileNames: "cards.mjs" } } },
});
const { ContactsIcon, ContactList, PollPrompt, PollResult } =
  await import(pathToFileURL(outDir + "/cards.mjs"));
const render = (component, props) => renderToStaticMarkup(createElement(component, props));
const load = folder => loadValidatedGamePackage({
  readText: path => readFile(new URL(`../${folder}/${path}`, import.meta.url), "utf8"),
});

test("avatar markup has a decorative fallback and a local image", async () => {
  const { Avatar } = await import(pathToFileURL(outDir + "/cards.mjs"));
  assert.equal(render(Avatar, {}), '<span class="game-avatar" aria-hidden="true"></span>');
  const markup = render(Avatar, { image: { url: "/portrait.png", mimeType: "image/png" } });
  assert.match(markup, /<img src="\/portrait.png" alt="" draggable="false"\/>/);
  assert.doesNotMatch(markup, /<button/);
});

test("contacts icon follows the registry, including an empty registry", async () => {
  const old = await load("game");
  assert.equal(render(ContactsIcon, getContactView(old, createInitialStoryState(old))), "");
  const empty = { ...old, contacts: [] };
  const view = getContactView(empty, createInitialStoryState(empty));
  assert.match(render(ContactsIcon, view), /Контакты/);
  assert.match(render(ContactList, view), /Пока нет/);
});

for (const option of ["first", "second"]) {
  test(`dance invitation through ${option} and a losing solo vote`, async () => {
    const game = await load("game-polls-contacts");
    let state = createInitialStoryState(game);
    const cards = () => render(ContactList, getContactView(game, state));
    const step = () => {
      const result = stepStory(game, state, state.cursor);
      assert.equal(result.status, "applied", result.reason);
      state = result.state;
    };
    const vote = id => {
      const poll = getPendingPoll(game, state);
      const result = selectPollOption(game, state, poll.cursor, poll.chat_id, poll.message_id, id);
      assert.equal(result.status, "applied", result.reason);
      state = result.state;
    };
    assert.doesNotMatch(cards(), /Роман|Лис|swingfox/);
    while (state.cursor.commandId !== "guess") step();
    assert.match(cards(), /Роман.*Чат · После работы/);
    assert.doesNotMatch(cards(), /Лис|swingfox/);
    while (!getPendingPoll(game, state)) step();
    assert.match(cards(), /Профиль · Лис в кедах/);
    const prompt = { poll: getPendingPoll(game, state), sender: "Роман" };
    const html = render(PollPrompt, prompt);
    assert.match(html, /Роман.*Где танцуем/);
    assert.equal(html.match(/<button/g).length, 2);
    assert.doesNotMatch(html, /Победитель|Ваш голос|Предложишь|outdoors| — [0-9]/);
    assert.match(render(PollPrompt, { ...prompt, hints: true }), /Предложишь/);
    vote(option);
    step();
    assert.equal(state.cursor.episodeId, option === "first" ? "roof" : "hall");
    while (!getPendingPoll(game, state)) step();
    vote("second");
    assert.equal(state.variables.solo, true);
    const results = getPollResults(game, state);
    assert.deepEqual(results.map(r => r.winnerId), [option, "first"]);
    const history = results.map(result => render(PollResult, { result })).join("");
    assert.equal(history.match(/Победитель/g).length, 2);
    assert.match(history, /В парах<\/span><strong>2<\/strong>.*Победитель.*Соло<\/span><strong>1<\/strong>.*Ваш голос/);
    assert.doesNotMatch(history, /<button|Предложишь/);
  });
}

test("message projections render named reactions and gate deleted originals", async () => {
  const { MessageBody } = await import(pathToFileURL(outDir + "/cards.mjs"));
  const body = message => render(MessageBody, { message });
  const visible = body({ text: "Кораблик", reactions: [
    { actorId: "liza", displayName: "Лиза", emoji: "❤️" },
    { actorId: "mira", displayName: "Мира", emoji: "❤️" },
  ] });
  assert.match(visible, /❤️ Лиза.*❤️ Мира/);
  assert.doesNotMatch(visible, /button/);
  for (const canReveal of [false, true]) {
    const html = body({ text: "Сообщение удалено", deleted: true, canReveal });
    assert.match(html, /Сообщение удалено/);
    assert.equal(html.includes("Посмотреть удалённое сообщение"), canReveal);
    assert.doesNotMatch(html, /Кораблик|❤️|img/);
  }
});

test("meta viewer labels player-only text and respects projected attachment blur", async () => {
  await build({
    logLevel: "error",
    build: { ssr: "src/GamePhone.tsx", outDir, emptyOutDir: false,
      rollupOptions: { output: { entryFileNames: "phone.mjs" } } },
  });
  const { MediaViewer } = await import(pathToFileURL(outDir + "/phone.mjs"));
  const meta = { text: "Черновик" };
  const html = render(MediaViewer, { meta });
  assert.match(html, /Только для игрока.*Герой этого не знает.*Черновик/);
  assert.doesNotMatch(html, /img/);
  for (const blur of [true, false]) {
    const attachment = { id: "dance", url: "/dance.jpg", kind: "image", nsfw: true, blur };
    const photo = render(MediaViewer, { meta: { ...meta, attachment }, blur: !blur });
    assert.match(photo, /<img.*dance.jpg.*Черновик/);
    assert.equal(photo.includes("game-media-blurred"), blur);
    assert.equal(photo.includes("Снять размытие"), blur);
  }
  assert.doesNotMatch(html, /Снять размытие/);
  const normal = render(MediaViewer, {
    resource: { id: "park", url: "/park.png", kind: "image", nsfw: false }, blur: true, caption: "На прогулке",
  });
  assert.match(normal, /park.png.*На прогулке/);
  assert.doesNotMatch(normal, /Снять размытие|game-media-blurred|Только для игрока/);
});

test("authored forwarded messages display ordered text without exposing source data", async () => {
  const { MessageBody } = await import(pathToFileURL(outDir + "/cards.mjs"));
  const forwarded = { source: "Другой разговор", messages: [
    { id: "a", author: "Мира", text: "Привет!" },
    { id: "b", author: "Друг", text: "Спасибо!" },
  ] };
  const markup = render(MessageBody, { message: { forwarded } });
  assert.match(markup, /Пересланные сообщения.*Другой разговор.*Мира.*Привет!.*Друг.*Спасибо!/);
  assert.doesNotMatch(markup, /<button|<img/);
  assert.doesNotMatch(render(MessageBody, { message: { forwarded, deleted: true } }), /Привет!/);
});
