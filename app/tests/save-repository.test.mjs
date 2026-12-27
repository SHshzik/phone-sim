import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createSaveRepository, SaveRepositoryError } from "../src/platform/save-repository.ts";
import { createCurrentSave, createProfileSave, createSlotSave, SaveDataError, serializeSave } from "../src/save-data.ts";
import { createInitialStoryState, stepStory } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1-media/", import.meta.url);
const savedAt = "2026-12-27T15:00:00Z";

async function loadGame(id) {
  return loadValidatedGamePackage({
    async readText(path) {
      const json = await readFile(new URL(path, fixture), "utf8");
      return path === "game.json" ? JSON.stringify({ ...JSON.parse(json), id }) : json;
    },
  });
}

function memoryTransport() {
  const games = new Map();
  const key = ({ kind, slotId }) => kind === "slot" ? `slot/${slotId}` : kind;
  return {
    async read(address) { return games.get(address.gameId)?.get(key(address)) ?? null; },
    async write(address, json) {
      if (!games.has(address.gameId)) games.set(address.gameId, new Map());
      games.get(address.gameId).set(key(address), json);
    },
    async listSlots(gameId) {
      return [...(games.get(gameId)?.keys() ?? [])].filter((item) => item.startsWith("slot/"))
        .map((item) => item.slice("slot/".length)).sort();
    },
  };
}

test("writes codec JSON and reads independent records from a fresh repository", async () => {
  const game = await loadGame("first_game");
  const other = await loadGame("other_game");
  const storage = memoryTransport();
  const repo = createSaveRepository(storage);
  const current = { gameId: game.manifest.id, kind: "current" };
  const profile = { ...current, kind: "profile" };
  const slot = { ...current, kind: "slot", slotId: "slot-1" };
  const second = { ...slot, slotId: "slot-2" };
  const otherCurrent = { ...current, gameId: other.manifest.id };
  const start = createInitialStoryState(game);
  const later = stepStory(game, start, start.cursor).state;

  assert.equal(await repo.read(game, current), null);
  assert.equal(await repo.read(game, profile), null);
  assert.equal(await repo.read(game, slot), null);
  assert.deepEqual(await repo.listSlots(game.manifest.id), []);
  const records = [
    [current, createCurrentSave(game, start, savedAt)],
    [profile, createProfileSave(game)],
    [slot, createSlotSave(game, slot.slotId, start, savedAt)],
    [second, createSlotSave(game, second.slotId, later, savedAt)],
  ];
  for (const [address, record] of records) {
    await repo.write(game, address, record);
    assert.equal(await storage.read(address), serializeSave(game, record));
  }
  await repo.write(other, otherCurrent, createCurrentSave(other, createInitialStoryState(other), savedAt));
  const reopened = createSaveRepository(storage);
  for (const [address, record] of records) {
    assert.deepEqual(await reopened.read(game, address), record);
  }
  assert.deepEqual(await reopened.listSlots(game.manifest.id), ["slot-1", "slot-2"]);
  assert.deepEqual(await reopened.listSlots(other.manifest.id), []);
  const update = createCurrentSave(game, later, savedAt);
  await reopened.write(game, current, update);
  assert.deepEqual(await repo.read(game, current), update);
  assert.deepEqual(await repo.read(game, slot), records[2][1]);
  assert.deepEqual(await repo.read(game, profile), records[1][1]);
  assert.deepEqual((await repo.read(other, otherCurrent)).story, createInitialStoryState(other));
});

test("distinguishes missing, damaged, incompatible and I/O results with addresses", async () => {
  const game = await loadGame("test_game");
  const storage = memoryTransport();
  const repo = createSaveRepository(storage);
  const bad = { gameId: game.manifest.id, kind: "slot", slotId: "bad" };
  const good = { ...bad, slotId: "good" };
  const profile = { gameId: bad.gameId, kind: "profile" };
  const story = createInitialStoryState(game);
  const valid = createSlotSave(game, good.slotId, story, savedAt);
  const settings = createProfileSave(game);
  await repo.write(game, good, valid);
  await repo.write(game, profile, settings);

  assert.equal(await repo.read(game, bad), null);
  for (const [json, code, field] of [
    ["{", "INVALID_JSON", "$"],
    [JSON.stringify({ ...valid, slot_id: bad.slotId, save_version: 2 }), "UNSUPPORTED_VERSION", "save_version"],
    [JSON.stringify({ ...valid, slot_id: bad.slotId, story: { ...story, storyMinutes: 0 } }), "INCOMPATIBLE_STORY", "story"],
    [JSON.stringify({ ...valid, game_id: "another_game" }), "WRONG_GAME", "game_id"],
    [JSON.stringify(valid), "INVALID_FIELD", "slot_id"],
    [JSON.stringify(settings), "WRONG_KIND", "kind"],
  ]) {
    await storage.write(bad, json);
    await assert.rejects(repo.read(game, bad), (error) =>
      error instanceof SaveRepositoryError && error.cause instanceof SaveDataError &&
      error.address === bad && error.operation === "read" && error.code === code && error.field === field);
    assert.equal(await storage.read(bad), json);
    assert.deepEqual(await repo.read(game, good), valid);
    assert.deepEqual(await repo.read(game, profile), settings);
    assert.deepEqual(await repo.listSlots(game.manifest.id), ["bad", "good"]);
  }

  await assert.rejects(repo.write(game, bad, valid), { code: "INVALID_FIELD", field: "slot_id", operation: "write" });
  await assert.rejects(repo.write(game, good, { ...valid, story: { ...story, storyMinutes: 0 } }),
    { code: "INCOMPATIBLE_STORY", field: "story", operation: "write" });
  await assert.rejects(repo.write(game, good, settings), { code: "WRONG_KIND", field: "kind" });
  await assert.rejects(repo.read(game, { ...good, gameId: "another_game" }), { code: "WRONG_GAME", field: "game_id" });
  assert.deepEqual(await repo.read(game, good), valid);

  const io = { code: "IO", field: null, message: "Permission denied" };
  const failing = createSaveRepository({
    async read() { throw io; },
    async write() { throw io; },
    async listSlots() { throw new Error("transport disconnected"); },
  });
  await assert.rejects(failing.read(game, good), { code: "IO", operation: "read", cause: io });
  await assert.rejects(failing.write(game, good, valid), { code: "IO", operation: "write", cause: io });
  await assert.rejects(failing.listSlots(game.manifest.id), { code: "IO", operation: "listSlots" });
});
