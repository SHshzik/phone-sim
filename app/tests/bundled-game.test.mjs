import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";
import { bundledMediaPlugin } from "../scripts/bundled-media-plugin.mjs";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createInitialStoryState, formatStoryMinutes, getPendingChoice } from "../src/story-execution.ts";

const appRoot = fileURLToPath(new URL("../", import.meta.url));

async function openBundledSource(t, root) {
  const vite = await createServer({
    root,
    configFile: false,
    plugins: [bundledMediaPlugin()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
  });
  t.after(() => vite.close());
  const module = await vite.ssrLoadModule("/src/platform/bundled-game.ts");
  return module.bundledGameSource;
}

test("uses the built-in author's package through Vite's text source and rejects unknown paths", async (t) => {
  const source = await openBundledSource(t, appRoot);
  const game = await loadValidatedGamePackage(source);
  assert.deepEqual(game.chapters.map(({ episodes }) => episodes.length), [2, 2]);
  assert.equal(game.chats.length, 3);
  for (const path of ["missing.json", "../game/game.json", "/game.json", "https://example.org/game.json"]) {
    await assert.rejects(source.readText(path), /отсутствует во встроенном пакете/);
  }
});

const fixtureMedia = new Map([
  ["media/cafe_sign.jpg", "bridge.JPG"],
  ["media/evening_portrait.jpg", "clouds.jpeg"],
  ["media/group_photo.png", "park.png"],
  ["media/night_lights.gif", "fountain.gif"],
]);

async function prepareFixtureMedia(game) {
  return prepareGameMedia(game, {
    find(path) {
      const fixture = fixtureMedia.get(path);
      if (fixture) return {
        url: `/bundled/${path}`,
        readBytes: () => readFile(join(appRoot, "tests/fixtures/game-v1-media/media", fixture)),
      };
    },
  });
}

test("restores the bundled story at a choice and keeps the profile across slot and new-game operations", async (t) => {
  const game = await loadValidatedGamePackage(await openBundledSource(t, appRoot));
  const media = await prepareFixtureMedia(game);
  const files = new Map();
  const addressKey = ({ kind, slotId }) => slotId ?? kind;
  const repository = createSaveRepository({
    async read(address) { return files.get(addressKey(address)) ?? null; },
    async write(address, json) { files.set(addressKey(address), json); },
    async listSlots() { return [...files.keys()].filter((key) => key.startsWith("slot-")); },
  });
  const timers = new Set();
  let now = 0;
  async function open() {
    const result = await openPersistentSession(game, {
      media, repository,
      now: () => now,
      savedAt: () => "2026-12-27T18:00:00Z",
      schedule(_, callback) {
        timers.add(callback);
        return () => timers.delete(callback);
      },
    });
    assert.equal(result.status, "ready");
    return result.session;
  }
  function tick() {
    const [callback] = timers;
    assert.ok(timers.delete(callback));
    now += 10_000;
    callback();
  }

  const first = await open();
  assert.equal(files.size, 0);
  assert.equal(timers.size, 0);
  first.activate({ screen: "messenger" });
  tick();
  first.activate({ screen: "chat", chatId: "yuna" });
  for (let count = 0; count < 4; count += 1) tick();
  assert.equal(first.getView().choice.options.length, 1);
  first.selectChoice(first.getStory().cursor, "reply_1");
  tick();
  const before = first.getStory();
  assert.equal(first.getView().choice.options.length, 2);

  first.activate({ screen: "blocked" });
  await first.saveSlot("slot-1");
  const settings = { speed: 2, autoReplies: true, blur: false, showChoiceConsequences: false };
  first.setSettings(settings);
  await first.flush();
  assert.equal(timers.size, 0);

  // Simulate records written by the previous v1 codec using the accepted author package.
  for (const key of ["current", "slot-1"]) {
    const old = JSON.parse(files.get(key));
    delete old.story.variables;
    files.set(key, JSON.stringify(old));
  }
  const oldCurrent = files.get("current");

  const resumed = await open();
  assert.deepEqual(resumed.getStory(), before);
  assert.equal(files.get("current"), oldCurrent);
  assert.deepEqual(resumed.getSettings(), settings);
  assert.deepEqual(resumed.getCollection().openedMediaIds, ["evening_portrait"]);
  assert.equal(resumed.getView().context.screen, "home");
  assert.equal(timers.size, 0);
  resumed.activate({ screen: "chat", chatId: "yuna" });
  assert.equal(resumed.getView().choice.options.length, 2);
  assert.equal(timers.size, 0);
  resumed.selectChoice(resumed.getStory().cursor, "reply_2");
  resumed.activate({ screen: "settings" });
  await resumed.saveSlot("slot-2");

  files.set("slot-3", "{");
  assert.equal((await resumed.inspectSlot("slot-3")).status, "error");
  await assert.rejects(resumed.saveSlot("slot-3", { overwrite: true }), { code: "INVALID_JSON" });
  assert.equal(files.get("slot-3"), "{");
  await resumed.loadSlot("slot-1");
  assert.deepEqual(resumed.getStory(), before);
  assert.equal((await resumed.inspectSlot("slot-2")).status, "saved");
  assert.deepEqual((await open()).getStory(), before);
  await resumed.startNewStory();
  assert.deepEqual(resumed.getStory(), createInitialStoryState(game));
  assert.deepEqual(resumed.getSettings(), settings);
  assert.deepEqual(resumed.getCollection().openedMediaIds, ["evening_portrait"]);
  assert.equal((await resumed.inspectSlot("slot-1")).status, "saved");
});

function playWithClock(game, media) {
  let state = createInitialStoryState(game);
  let time = 0;
  const pending = new Map();
  const observed = [];
  const playback = createPhonePlayback(game, {
    media,
    now: () => time,
    schedule(delay, callback) {
      pending.set(callback, time + delay);
      return () => pending.delete(callback);
    },
    readStory: () => state,
    commitStory(next) {
      state = next;
      observed.push(next);
    },
  });
  return {
    playback, pending, observed, readStory: () => state,
    tick(elapsed = 0) {
      time += elapsed;
      for (const [callback, due] of [...pending]) {
        if (due <= time && pending.delete(callback)) callback();
      }
    },
  };
}

test("plays the bundled story with the real phone adapter across both chapters", async (t) => {
  const game = await loadValidatedGamePackage(await openBundledSource(t, appRoot));
  const { playback, pending, observed, readStory, tick } = playWithClock(game, await prepareFixtureMedia(game));
  const available = () => playback.getView().availableChats.map(({ id }) => id);
  const open = (chatId) => playback.update({ screen: "chat", chatId }, 1, autoReplies);
  let autoReplies = false;

  const gallery = () => playback.getGallery().map(({ group, status }) => [group, status]);
  assert.deepEqual(gallery(), [["Встреча", "locked"], ["Встреча", "locked"], ["Поздний вечер", "locked"]]);
  assert.equal(playback.getGalleryResource("night_lights"), undefined);
  assert.deepEqual(available(), []);
  assert.equal(open("yuna"), false);
  tick(10_000);
  assert.equal(readStory().storyMinutes, 1431);
  playback.update({ screen: "messenger" }, 1, false);
  tick();
  assert.deepEqual(available(), ["yuna"]);
  assert.equal(playback.getView().route.waitingForChat, true);
  assert.equal(readStory().messages.length, 0);
  assert.equal(open("yuna"), true);
  tick(1000);
  tick(1000);
  tick(1000);
  const beforePortrait = readStory();
  assert.equal(playback.getMessageAttachment("yuna", "cafe").mimeType, "image/jpeg");
  assert.equal(playback.getGalleryResource("cafe_sign"), undefined);
  assert.equal(playback.getMessageAttachment("yuna", "portrait"), undefined);
  for (const screen of ["messenger", "home", "settings", "gallery", "blocked"]) {
    playback.update({ screen }, 1, false);
    tick(10_000);
    assert.strictEqual(readStory(), beforePortrait);
  }
  open("yuna");
  tick(3999);
  assert.strictEqual(readStory(), beforePortrait);
  tick(1);
  assert.equal(readStory().messages.at(-1).message_id, "portrait");

  assert.deepEqual(gallery(), [["Встреча", "opened"], ["Встреча", "locked"], ["Поздний вечер", "locked"]]);
  assert.equal(playback.getGalleryResource("evening_portrait").nsfw, true);
  assert.equal(playback.getGalleryResource("evening_portrait"), playback.getMessageAttachment("yuna", "portrait"));
  assert.ok(readStory().messages.at(-1).text);

  const route = ["yuna"];
  const unlocks = [...available()];
  const expectedMessages = ["greeting", "cafe", "portrait"];
  const expectedEpisodes = ["meeting_point", "find_the_table", "at_the_table", "walk_home"];
  const episodes = game.chapters.flatMap(({ episodes }) => episodes);
  for (const episode of episodes) {
    for (const command of episode.commands) {
      if (["open_yuna", "greeting", "cafe", "portrait"].includes(command.id)) continue;
      const before = readStory();
      assert.deepEqual(before.cursor, { episodeId: episode.id, commandId: command.id });
      if (command.type === "unlock_chat") {
        assert.equal(open(command.chat_id), false);
        assert.deepEqual(playback.getChatHistory(command.chat_id), []);
        tick();
        unlocks.push(command.chat_id);
        assert.deepEqual(available(), unlocks);
        assert.strictEqual(readStory().messages, before.messages);
        assert.equal(readStory().storyMinutes, before.storyMinutes);
        continue;
      }
      if (command.type === "advance_time") {
        tick();
        assert.equal(readStory().storyMinutes, before.storyMinutes + 15);
        assert.deepEqual(formatStoryMinutes(readStory().storyMinutes), { day: 2, hhmm: "00:10" });
        assert.strictEqual(readStory().messages, before.messages);
        continue;
      }
      if (command.chat_id !== route.at(-1)) {
        const view = playback.getView();
        assert.equal(view.route.chat.id, command.chat_id);
        assert.equal(view.route.waitingForChat, true);
        assert.equal(view.choice, undefined);
        tick(10_000);
        assert.strictEqual(readStory(), before);
        open(command.chat_id);
        route.push(command.chat_id);
      }
      if (command.id === "directions") {
        tick(1000);
        open("yuna");
        tick(10_000);
        assert.strictEqual(readStory(), before);
        open("matvey");
        tick(3999);
        assert.strictEqual(readStory(), before);
        tick(1);
      } else if (command.type === "choice") {
        const option = getPendingChoice(game, before).options.at(-1);
        assert.deepEqual(playback.getView().choice.cursor, before.cursor);
        assert.equal(playback.accelerate(before.cursor), false);
        if (command.id === "bye") {
          autoReplies = true;
          open(command.chat_id);
          const [oldReply] = pending.keys();
          for (const screen of ["messenger", "home", "settings", "gallery", "blocked"]) {
            playback.update({ screen }, 1, true);
            oldReply();
            tick(10_000);
            assert.strictEqual(readStory(), before);
            open(command.chat_id);
          }
          open("yuna");
          tick();
          assert.strictEqual(readStory(), before);
          open(command.chat_id);
          tick();
        } else if (autoReplies && command.options.length === 1) {
          tick();
        } else {
          tick();
          assert.strictEqual(readStory(), before);
          assert.equal(playback.selectChoice(before.cursor, option.id), true);
        }
      } else {
        assert.equal(playback.accelerate(before.cursor), true);
      }
      const sent = readStory().messages.at(-1);
      const messageId = command.type === "choice" ? command.options.at(-1).message_id : command.message_id;
      expectedMessages.push(messageId);
      assert.equal(sent.message_id, messageId);
      if (messageId === "table_photo") {
        assert.equal(sent.text, undefined);
        assert.equal(playback.getMessageAttachment("table", messageId).mimeType, "image/png");
        assert.deepEqual(gallery(), [["Встреча", "opened"], ["Встреча", "opened"], ["Поздний вечер", "locked"]]);
      }
      if (messageId === "forward") {
        assert.ok(sent.text);
        assert.equal(playback.getMessageAttachment("yuna", messageId), playback.getMessageAttachment("table", "table_photo"));
        assert.equal(playback.getCollection().openedMediaIds.length, 2);
      }
      if (messageId === "lights") {
        assert.equal(playback.getMessageAttachment("yuna", messageId).mimeType, "image/gif");
        assert.equal(playback.getGalleryResource("night_lights").kind, "gif");
      }
      assert.equal(sent.sentAtMinutes, before.storyMinutes + (command.advance_minutes ?? 0));
      for (const chatId of available()) {
        assert.deepEqual(playback.getChatHistory(chatId), readStory().messages.filter(({ chat_id }) => chat_id === chatId));
      }
    }
    assert.equal(readStory().status, "episode-completed");
    const complete = readStory();
    const [oldTransition] = pending.keys();
    playback.update({ screen: "gallery" }, 1, autoReplies);
    oldTransition();
    tick();
    assert.strictEqual(readStory(), complete);
    open(route.at(-1));
    tick();
    assert.strictEqual(readStory().messages, complete.messages);
  }
  assert.deepEqual(route, ["yuna", "matvey", "table", "yuna"]);
  assert.deepEqual(unlocks, ["yuna", "matvey", "table"]);
  assert.deepEqual(observed.filter(({ status }) => status === "episode-completed").map(({ cursor }) => cursor.episodeId), expectedEpisodes);
  assert.equal(readStory().status, "story-completed");
  assert.equal(pending.size, 0);
  assert.deepEqual(readStory().messages.map(({ message_id }) => message_id), expectedMessages);
  assert.ok(expectedMessages.length >= 25 && expectedMessages.length <= 35);
  assert.equal(new Set(expectedMessages).size, expectedMessages.length);
  assert.deepEqual(gallery(), [["Встреча", "opened"], ["Встреча", "opened"], ["Поздний вечер", "opened"]]);
  assert.deepEqual(playback.getCollection().openedMediaIds, ["evening_portrait", "group_photo", "night_lights"]);
  assert.equal(readStory().messages.filter(({ media_id }) => media_id === "group_photo").length, 2);
  assert.deepEqual(formatStoryMinutes(playback.getChatHistory("yuna")[0].sentAtMinutes), { day: 1, hhmm: "23:51" });
  assert.equal(formatStoryMinutes(playback.getChatHistory("yuna").at(-1).sentAtMinutes).day, 2);
  assert.deepEqual(formatStoryMinutes(playback.getChatHistory("table")[0].sentAtMinutes), { day: 2, hhmm: "00:11" });
});

test("advances empty episodes on separate active ticks and stops after completion", async () => {
  const manifest = JSON.parse(await readFile(join(appRoot, "game/game.json"), "utf8"));
  const emptyFiles = new Map(manifest.chapters.flatMap(({ episodes }) =>
    episodes.map(({ file, id }) => [file, JSON.stringify({ id, commands: [] })])));
  const game = await loadValidatedGamePackage({
    readText: async (path) => emptyFiles.get(path) ?? readFile(join(appRoot, "game", path), "utf8"),
  });
  const { playback, pending, observed, readStory, tick } = playWithClock(game, await prepareFixtureMedia(game));
  playback.update({ screen: "messenger" }, 1, false);
  assert.equal(observed.length, 0);
  for (let index = 0; index < emptyFiles.size; index++) {
    assert.equal(pending.size, 1);
    tick();
    assert.equal(observed.length, index + 1);
  }
  assert.equal(readStory().status, "story-completed");
  assert.deepEqual(readStory().messages, []);
  assert.equal(pending.size, 0);
});

test("replacing JSON in the author package changes the executed message through the actual Vite adapter", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "phonesim-package-"));
  await cp(join(appRoot, "game"), join(root, "game"), { recursive: true });
  await cp(join(appRoot, "src"), join(root, "src"), { recursive: true });

  const manifest = JSON.parse(await readFile(join(root, "game/game.json"), "utf8"));
  const file = join(root, "game", manifest.chapters[0].episodes[0].file);
  const episode = JSON.parse(await readFile(file, "utf8"));
  const changedText = "Проверка замены пакета: встречаемся у входа.";
  const firstMessage = episode.commands.find(({ type }) => type === "message");
  assert.notEqual(firstMessage.text, changedText);
  firstMessage.text = changedText;
  await writeFile(file, JSON.stringify(episode));

  const source = await openBundledSource(t, root);
  t.after(() => rm(root, { recursive: true, force: true }));
  const game = await loadValidatedGamePackage(source);
  const { playback, readStory, tick } = playWithClock(game, await prepareFixtureMedia(game));
  playback.update({ screen: "messenger" }, 1, false);
  tick();
  playback.update({ screen: "chat", chatId: firstMessage.chat_id }, 1, false);
  tick(firstMessage.delay_ms ?? 1000);
  assert.deepEqual(readStory().messages.map(({ text }) => text), [changedText]);
});

test("invalid embedded JSON reaches the loader as text and returns a file diagnostic", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "phonesim-invalid-"));
  await mkdir(join(root, "game"));
  await cp(join(appRoot, "src"), join(root, "src"), { recursive: true });
  await writeFile(join(root, "game/game.json"), "{");

  const source = await openBundledSource(t, root);
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(loadValidatedGamePackage(source), { code: "INVALID_JSON", file: "game.json" });
});
