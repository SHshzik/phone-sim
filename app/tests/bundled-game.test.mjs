import assert from "node:assert/strict";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createInitialStoryState, formatStoryMinutes, getPendingChoice } from "../src/story-execution.ts";

const appRoot = fileURLToPath(new URL("../", import.meta.url));

async function openBundledSource(t, root) {
  const vite = await createServer({
    root,
    configFile: false,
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

function playWithClock(game) {
  let state = createInitialStoryState(game);
  let time = 0;
  const pending = new Map();
  const observed = [];
  const playback = createPhonePlayback(game, {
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
  const { playback, pending, observed, readStory, tick } = playWithClock(game);
  const available = () => playback.getView().availableChats.map(({ id }) => id);
  const open = (chatId) => playback.update({ screen: "chat", chatId }, 1, autoReplies);
  let autoReplies = false;

  assert.deepEqual(available(), []);
  assert.equal(open("vera"), false);
  tick(10_000);
  assert.equal(readStory().storyMinutes, 1431);
  playback.update({ screen: "messenger" }, 1, false);
  tick();
  assert.deepEqual(available(), ["vera"]);
  assert.equal(playback.getView().route.waitingForChat, true);
  assert.equal(readStory().messages.length, 0);
  assert.equal(open("vera"), true);
  tick(1000);
  tick(1000);
  const beforeCompliment = readStory();
  for (const screen of ["messenger", "home", "settings"]) {
    playback.update({ screen }, 1, false);
    tick(10_000);
    assert.strictEqual(readStory(), beforeCompliment);
  }
  open("vera");
  tick(3999);
  assert.strictEqual(readStory(), beforeCompliment);
  tick(1);
  assert.equal(readStory().messages.at(-1).message_id, "compliment");

  const route = ["vera"];
  const unlocks = [...available()];
  const expectedMessages = ["parcel", "compliment"];
  const expectedEpisodes = ["last_lantern", "tram_stop", "under_the_projector", "on_the_stairs"];
  const episodes = game.chapters.flatMap(({ episodes }) => episodes);
  for (const episode of episodes) {
    for (const command of episode.commands) {
      if (["open_vera", "parcel", "compliment"].includes(command.id)) continue;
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
      if (command.id === "answer") {
        tick(1000);
        open("vera");
        tick(10_000);
        assert.strictEqual(readStory(), before);
        open("roman");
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
          for (const screen of ["messenger", "home", "settings"]) {
            playback.update({ screen }, 1, true);
            oldReply();
            tick(10_000);
            assert.strictEqual(readStory(), before);
            open(command.chat_id);
          }
          open("vera");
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
      assert.equal(sent.sentAtMinutes, before.storyMinutes + (command.advance_minutes ?? 0));
      for (const chatId of available()) {
        assert.deepEqual(playback.getChatHistory(chatId), readStory().messages.filter(({ chat_id }) => chat_id === chatId));
      }
    }
    assert.equal(readStory().status, "episode-completed");
    const complete = readStory();
    const [oldTransition] = pending.keys();
    playback.update({ screen: "messenger" }, 1, autoReplies);
    oldTransition();
    tick();
    assert.strictEqual(readStory(), complete);
    open(route.at(-1));
    tick();
    assert.strictEqual(readStory().messages, complete.messages);
  }
  assert.deepEqual(route, ["vera", "roman", "rooftop", "vera"]);
  assert.deepEqual(unlocks, ["vera", "roman", "rooftop"]);
  assert.deepEqual(observed.filter(({ status }) => status === "episode-completed").map(({ cursor }) => cursor.episodeId), expectedEpisodes);
  assert.equal(readStory().status, "story-completed");
  assert.equal(pending.size, 0);
  assert.deepEqual(readStory().messages.map(({ message_id }) => message_id), expectedMessages);
  assert.ok(expectedMessages.length >= 30 && expectedMessages.length <= 40);
  assert.equal(new Set(expectedMessages).size, expectedMessages.length);
  assert.deepEqual(formatStoryMinutes(playback.getChatHistory("vera")[0].sentAtMinutes), { day: 1, hhmm: "23:51" });
  assert.equal(formatStoryMinutes(playback.getChatHistory("vera").at(-1).sentAtMinutes).day, 2);
  assert.deepEqual(formatStoryMinutes(playback.getChatHistory("rooftop")[0].sentAtMinutes), { day: 2, hhmm: "00:11" });
});

test("advances empty episodes on separate active ticks and stops after completion", async () => {
  const manifest = JSON.parse(await readFile(join(appRoot, "game/game.json"), "utf8"));
  const emptyFiles = new Map(manifest.chapters.flatMap(({ episodes }) =>
    episodes.map(({ file, id }) => [file, JSON.stringify({ id, commands: [] })])));
  const game = await loadValidatedGamePackage({
    readText: async (path) => emptyFiles.get(path) ?? readFile(join(appRoot, "game", path), "utf8"),
  });
  const { playback, pending, observed, readStory, tick } = playWithClock(game);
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
  await mkdir(join(root, "src/platform"), { recursive: true });
  await copyFile(join(appRoot, "src/platform/bundled-game.ts"), join(root, "src/platform/bundled-game.ts"));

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
  const { playback, readStory, tick } = playWithClock(game);
  playback.update({ screen: "messenger" }, 1, false);
  tick();
  playback.update({ screen: "chat", chatId: firstMessage.chat_id }, 1, false);
  tick(firstMessage.delay_ms);
  assert.deepEqual(readStory().messages.map(({ text }) => text), [changedText]);
});

test("invalid embedded JSON reaches the loader as text and returns a file diagnostic", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "phonesim-invalid-"));
  await mkdir(join(root, "game"));
  await mkdir(join(root, "src/platform"), { recursive: true });
  await copyFile(join(appRoot, "src/platform/bundled-game.ts"), join(root, "src/platform/bundled-game.ts"));
  await writeFile(join(root, "game/game.json"), "{");

  const source = await openBundledSource(t, root);
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(loadValidatedGamePackage(source), { code: "INVALID_JSON", file: "game.json" });
});
