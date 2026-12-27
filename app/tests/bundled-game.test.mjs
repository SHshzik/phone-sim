import assert from "node:assert/strict";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createInitialStoryState, getStartEpisode, stepStory } from "../src/story-execution.ts";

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
  assert.equal(getStartEpisode(game).commands.length, 8);
  assert.equal(game.chats.length, 1);
  assert.deepEqual(new Set(getStartEpisode(game).commands.map(({ sender_id }) => sender_id)),
    new Set(game.chats[0].member_ids));
  for (const path of ["missing.json", "../game/game.json", "/game.json", "https://example.org/game.json"]) {
    await assert.rejects(source.readText(path), /отсутствует во встроенном пакете/);
  }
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
