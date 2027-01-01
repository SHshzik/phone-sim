import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage, validateGamePackage } from "../src/game-package-validation.ts";
import { loadGamePackage } from "../src/game-package.ts";
import { listStoryStartPoints, resolveStoryStart } from "../src/story-start.ts";

const manifest = {
  format_version: 1, id: "sample", title: "Test", player_character_id: "player", start_episode_id: "first",
  start_time: "21:45", initial_chat_ids: ["a"], files: { characters: "characters.json", chats: "chats.json", variables: "variables.json", contacts: "contacts.json" },
  chapters: [
    { id: "intro", episodes: [{ id: "first", file: "first.json" }] },
    { id: "meeting", episodes: [{ id: "second", file: "second.json" }] },
    { id: "empty", episodes: [] },
  ],
  start_points: [
    { id: "intro", title: "Начало", chapter_id: "intro", episode_id: "first" },
    { id: "agreed", title: "Договорились", chapter_id: "meeting", episode_id: "second", advance_minutes: 160, initial_chat_ids: ["a", "b"], unlock_contact_ids: ["friend"], variable_overrides: [{ variable_id: "agreed", value: true }, { variable_id: "score", value: 4 }, { variable_id: "place", value: "park" }] },
    { id: "not_agreed", title: "Не договорились", chapter_id: "meeting", episode_id: "second", initial_chat_ids: ["b"] },
  ],
};
const files = {
  "game.json": manifest,
  "characters.json": [{ id: "player", display_name: "Player" }, { id: "friend", display_name: "Friend" }],
  "chats.json": [{ id: "a", title: "A", member_ids: ["player", "friend"] }, { id: "b", title: "B", member_ids: ["player", "friend"] }],
  "variables.json": [{ id: "agreed", type: "boolean", initial_value: false }, { id: "score", type: "number", initial_value: 0 }, { id: "place", type: "string", initial_value: "home" }],
  "contacts.json": [{ id: "friend", character_id: "friend", description: "Other", initially_available: false }],
  "first.json": { id: "first", commands: [{ id: "message", type: "message", message_id: "old", chat_id: "a", sender_id: "friend", text: "Hello" }] },
  "second.json": { id: "second", commands: [{ id: "message", type: "message", message_id: "new", chat_id: "b", sender_id: "friend", text: "Meet" }] },
};
export async function storyStartFixture(edit = () => {}, structural = false) {
  const packageFiles = structuredClone(files);
  edit(packageFiles);
  return (structural ? loadGamePackage : loadValidatedGamePackage)({ readText: async path => JSON.stringify(packageFiles[path]) });
}

test("explicit entries only; each baseline resolves without executing commands", async () => {
  const game = await storyStartFixture();
  assert.deepEqual(listStoryStartPoints(game).map(x => x.id), ["intro", "agreed", "not_agreed"]);
  const normal = resolveStoryStart(game);
  assert.deepEqual(normal, { episodeId: "first", storyMinutes: 1305, availableChatIds: ["a"], unlockContactIds: [], variables: { agreed: false, score: 0, place: "home" } });
  assert.deepEqual(resolveStoryStart(game, "intro"), { ...normal, startPointId: "intro" });
  assert.deepEqual(resolveStoryStart(game, "agreed"), {
    startPointId: "agreed", episodeId: "second", storyMinutes: 1465, availableChatIds: ["a", "b"], unlockContactIds: ["friend"],
    variables: { agreed: true, score: 4, place: "park" },
  });
  assert.deepEqual(resolveStoryStart(game, "not_agreed")?.variables, normal.variables);
  assert.deepEqual(resolveStoryStart(game, "not_agreed")?.availableChatIds, ["b"]);
  assert.equal(resolveStoryStart(game, "unknown"), undefined);
  assert.deepEqual(listStoryStartPoints(await storyStartFixture(f => delete f["game.json"].start_points)), []);
});

test("rejects unknown fields, wrong type, empty title, fractional and negative time structurally", async () => {
  for (const patch of [{ unknown: true }, { title: " " }, { advance_minutes: -1 }, { advance_minutes: 0.5 }, { variable_overrides: [{ variable_id: "score", value: {} }] }]) {
    await assert.rejects(storyStartFixture(f => Object.assign(f["game.json"].start_points[0], patch)), { code: "INVALID_STRUCTURE" });
  }
});

test("diagnoses incorrect point id, chapter/episode, time, values and registry references", async () => {
  const invalidCases = [
    [{ id: "agreed" }, "DUPLICATE_ID"],
    [{ chapter_id: "missing" }, "UNKNOWN_CHAPTER"],
    [{ chapter_id: "empty" }, "INVALID_START_POINT"],
    [{ episode_id: "missing" }, "UNKNOWN_EPISODE"],
    [{ chapter_id: "intro" }, "INVALID_START_POINT"],
    [{ advance_minutes: Number.MAX_SAFE_INTEGER }, "INVALID_START_POINT"],
    [{ initial_chat_ids: ["b", "b"] }, "DUPLICATE_ID"],
    [{ initial_chat_ids: ["absent"] }, "UNKNOWN_CHAT"],
    [{ initial_chat_ids: [] }, "INVALID_START_POINT"],
    [{ unlock_contact_ids: ["absent"] }, "UNKNOWN_CONTACT"],
    [{ variable_overrides: [{ variable_id: "missing", value: true }] }, "UNKNOWN_VARIABLE"],
    [{ variable_overrides: [{ variable_id: "score", value: "text" }] }, "INVALID_START_POINT"],
    [{ variable_overrides: [{ variable_id: "score", value: 1 }, { variable_id: "score", value: 2 }] }, "DUPLICATE_ID"],
  ];
  for (const [patch, code] of invalidCases) {
    const game = await storyStartFixture(f => Object.assign(f["game.json"].start_points[2], patch), true);
    assert.ok(validateGamePackage(game).some(e => e.code === code && e.fieldPath.startsWith("/start_points/2/")), JSON.stringify(patch));
  }
});

test("rejects empty entry episodes and obligatory event targeting pre-entry history", async () => {
  const empty = await storyStartFixture(f => f["second.json"].commands = [], true);
  assert.ok(validateGamePackage(empty).some(e => e.code === "INVALID_START_POINT"));
  const absentHistory = await storyStartFixture(f => {
    f["second.json"].commands.unshift({ id: "delete", type: "delete_message", target_message_id: "old", sender_id: "friend", chat_id: "a" });
  }, true);
  assert.ok(validateGamePackage(absentHistory).some(e => e.code === "INVALID_START_POINT" && e.message.includes("old")));
});

for (const name of ["chloe_kat_chris", "game-coursework"]) {
  test(`real package ${name} unchanged and has no implicit entry points`, async () => {
    const game = await loadValidatedGamePackage({ readText: path => readFile(new URL(`../${name}/${path}`, import.meta.url), "utf8") });
    assert.equal(listStoryStartPoints(game).length, 0);
    assert.equal(resolveStoryStart(game).episodeId, game.manifest.start_episode_id);
  });
}
