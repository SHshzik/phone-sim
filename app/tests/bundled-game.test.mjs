import assert from "node:assert/strict";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createInitialStoryState, getPendingChoice, stepStory } from "../src/story-execution.ts";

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
  assert.deepEqual(game.chapters.map(({ episodes }) => episodes.length), [2, 1]);
  assert.equal(game.chats.length, 1);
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
  const chatId = game.chats[0].id;
  playback.update({ screen: "chat", chatId: chatId }, 1, false);
  tick(999);
  assert.equal(readStory().messages.length, 0);
  tick(1);
  assert.equal(readStory().messages.length, 1);
  tick(1000);
  playback.update({ screen: "home" }, 1, false);
  assert.equal(pending.size, 0);
  tick(10_000);
  playback.update({ screen: "chat", chatId: chatId }, 2, false);
  tick(3999);
  assert.equal(readStory().messages.length, 1);
  tick(1);
  assert.equal(readStory().messages.length, 2);

  const expected = readStory().messages.map(({ message_id }) => message_id);
  for (const { episodes } of game.chapters) {
    for (const episode of episodes) {
      for (const command of episode.commands) {
        if (expected.includes(command.message_id)) continue;
        const { cursor } = readStory();
        assert.deepEqual(cursor, { episodeId: episode.id, commandId: command.id });
        if (command.type === "choice") {
          const option = getPendingChoice(game, readStory()).options.at(-1);
          assert.equal(playback.accelerate(cursor), false);
          assert.equal(playback.selectChoice(cursor, option.id), true);
          expected.push(option.message_id);
        } else {
          assert.equal(playback.accelerate(cursor), true);
          expected.push(command.message_id);
        }
      }
      assert.equal(readStory().status, "episode-completed");
      const completed = readStory();
      const [oldTransition] = pending.keys();
      playback.update({ screen: "home" }, 2, false);
      oldTransition();
      tick();
      assert.strictEqual(readStory(), completed);
      playback.update({ screen: "chat", chatId: chatId }, 2, false);
      tick();
      assert.strictEqual(readStory().messages, completed.messages);
    }
  }
  assert.equal(readStory().status, "story-completed");
  assert.equal(pending.size, 0);
  assert.deepEqual(readStory().messages.map(({ message_id }) => message_id), expected);
  assert.equal(new Set(expected).size, expected.length);
  assert.equal(observed.filter(({ status }) => status === "episode-completed").length, 3);
  assert.ok(expected.length >= 20 && expected.length <= 35);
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
  assert.notEqual(episode.commands[0].text, changedText);
  episode.commands[0].text = changedText;
  await writeFile(file, JSON.stringify(episode));

  const source = await openBundledSource(t, root);
  t.after(() => rm(root, { recursive: true, force: true }));
  const game = await loadValidatedGamePackage(source);
  const initial = createInitialStoryState(game);
  const step = stepStory(game, initial, initial.cursor);
  assert.equal(step.status, "applied");
  assert.deepEqual(step.state.messages.map(({ text }) => text), [changedText]);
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
