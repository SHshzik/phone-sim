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

import { createInitialStoryState, advanceEpisode, stepStory, getNextStoryCommand, isValidStoryState, restoreStoryState } from "../src/story-execution.ts";
import { createCurrentSave, createSlotSave, createProfileSave, parseSave, serializeSave } from "../src/save-data.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";

test("named start executes only the actual suffix and validates its baseline in current and slot", async () => {
  const game = await storyStartFixture();
  let state = createInitialStoryState(game, "agreed");
  assert.equal(state.startPointId, "agreed");
  assert.deepEqual(state.visitedEpisodeIds, ["second"]);
  assert.deepEqual(state.messages, []);
  assert.equal(state.storyMinutes, 1465);
  assert.deepEqual(state.contacts.availableContactIds, ["friend"]);
  assert.ok(isValidStoryState(game, state));
  assert.equal(getNextStoryCommand(game, state)?.id, "message");
  const result = stepStory(game, state, state.cursor);
  assert.equal(result.status, "applied");
  state = result.state;
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].message_id, "new");
  assert.equal(advanceEpisode(game, state, "second").status, "applied");
  const savedAt = "2027-01-01T00:00:00Z";
  for (const save of [createCurrentSave(game, state, savedAt), createSlotSave(game, "slot-1", state, savedAt)]) {
    const restored = parseSave(game, save.kind, serializeSave(game, save));
    assert.deepEqual(restored.story, state);
  }
  for (const patch of [
    { startPointId: "unknown" }, { startPointId: "not_agreed" }, { startPointId: 5 },
    { storyMinutes: 1305 }, { availableChatIds: ["b"] }, { variables: { ...state.variables, score: 2 } },
    { visitedEpisodeIds: ["first", "second"] }, { contacts: { ...state.contacts, availableContactIds: [] } },
  ]) assert.equal(restoreStoryState(game, { ...state, ...patch }), undefined, JSON.stringify(patch));
  const incomplete = { ...state };
  delete incomplete.visitedEpisodeIds;
  assert.equal(restoreStoryState(game, incomplete), undefined);
  const missingId = { ...state };
  delete missingId.startPointId;
  assert.equal(restoreStoryState(game, missingId), undefined);
  assert.throws(() => createInitialStoryState(game, "missing"), /Неизвестная точка/);
});

test("persistent named start keeps slots, profile and read IDs and resets live history", async () => {
  const game = await storyStartFixture();
  const records = new Map();
  const key = ({ gameId, kind, slotId }) => [gameId, kind, slotId].join("/");
  const repository = createSaveRepository({
    read: async address => records.get(key(address)) ?? null,
    write: async (address, json) => { records.set(key(address), json); },
    listSlots: async () => ["slot-1"],
  });
  const savedAt = () => "2027-01-01T00:00:00Z";
  const options = { repository, savedAt, now: () => 0, schedule: () => () => {}, media: { resolve: () => undefined } };
  const initial = createInitialStoryState(game);
  const delivered = stepStory(game, initial, initial.cursor).state;
  await repository.write(game, { gameId: game.manifest.id, kind: "profile" },
    createProfileSave(game, undefined, { speed: 2, blur: true, autoReplies: false, showChoiceConsequences: true }, ["old"]));
  await repository.write(game, { gameId: game.manifest.id, kind: "slot", slotId: "slot-1" }, createSlotSave(game, "slot-1", delivered, savedAt()));
  let opened = await openPersistentSession(game, options);
  assert.equal(opened.status, "ready");
  await opened.session.startNewStory("agreed");
  assert.equal(opened.session.getStory().startPointId, "agreed");
  assert.equal(opened.session.getSettings().speed, 2);
  assert.ok(opened.session.isMessageRead("old"));
  assert.ok(!opened.session.isMessageRead("new"));
  assert.equal(opened.session.getStory().messages.length, 0);
  assert.equal((await opened.session.inspectSlot("slot-1")).status, "saved");
  await assert.rejects(opened.session.startNewStory("missing"), /Неизвестная точка/);
  assert.equal(opened.session.getStory().startPointId, "agreed");
  opened = await openPersistentSession(game, options);
  assert.equal(opened.status, "ready");
  assert.equal(opened.session.getStory().startPointId, "agreed");
  await opened.session.loadSlot("slot-1");
  assert.equal(opened.session.getStory().startPointId, undefined);
  assert.equal(opened.session.getStory().messages[0].message_id, "old");
});

test("two named baselines at same episode choose different actual route without prior choices", async () => {
  const game = await storyStartFixture(f => {
    f["game.json"].chapters.push({ id: "routes", episodes: [{ id: "yes", file: "yes.json" }, { id: "no", file: "no.json" }] });
    f["second.json"].commands.push({ id: "branch", type: "branch", condition: { variable_id: "agreed", op: "eq", value: true }, then_episode_id: "yes", else_episode_id: "no" });
    for (const id of ["yes", "no"]) f[`${id}.json`] = { id, commands: [{ id: "stop", type: "end_story" }] };
  });
  for (const [point, expected] of [["agreed", "yes"], ["not_agreed", "no"]]) {
    const start = createInitialStoryState(game, point);
    const delivered = stepStory(game, start, start.cursor).state;
    const branched = stepStory(game, delivered, delivered.cursor);
    assert.equal(branched.status, "applied");
    assert.deepEqual(branched.state.visitedEpisodeIds, ["second", expected]);
    assert.ok(isValidStoryState(game, branched.state));
    assert.deepEqual(branched.state.messages.map(m => m.message_id), ["new"]);
  }
});

import { renderPlayerText, getCharacterDisplayName, getPlayerName } from "../src/player-name.ts";

test("optional name is presentation only, per run, and validated in current and slot", async () => {
  const game = await storyStartFixture(f => {
    f["game.json"].allow_player_name = true;
    f["second.json"].commands[0].text = "Player, привет {player_name}! {player_name}";
  });
  const start = createInitialStoryState(game, "agreed", "  Аня $&  ");
  assert.equal(getPlayerName(game, start), "Аня $&");
  assert.equal(getCharacterDisplayName(game, start, "player"), "Аня $&");
  assert.equal(getCharacterDisplayName(game, start, "friend"), "Friend");
  const delivered = stepStory(game, start, start.cursor).state;
  assert.equal(delivered.messages[0].text, "Player, привет {player_name}! {player_name}");
  assert.equal(renderPlayerText(game, delivered, delivered.messages[0].text), "Player, привет Аня $&! Аня $&");
  assert.ok(isValidStoryState(game, delivered));
  const saved = createSlotSave(game, "slot-1", delivered, "2027-01-01T00:00:00Z");
  assert.equal(parseSave(game, "slot", serializeSave(game, saved)).story.playerName, "Аня $&");
  assert.equal(getPlayerName(game, createInitialStoryState(game)), "Player");
  for (const value of ["", " ", "a\n", "a".repeat(61), 3]) {
    assert.equal(restoreStoryState(game, { ...delivered, playerName: value }), undefined);
  }
  const fixed = await storyStartFixture();
  assert.throws(() => createInitialStoryState(fixed, undefined, "New"), /не разрешил/);
  assert.equal(restoreStoryState(fixed, { ...createInitialStoryState(fixed), playerName: "New" }), undefined);
});

test("fresh session requests name once; named starts and loaded slots keep independent names", async () => {
  const game = await storyStartFixture(f => f["game.json"].allow_player_name = true);
  const records = new Map(), key = address => JSON.stringify(address);
  const repository = createSaveRepository({
    read: async address => records.get(key(address)) ?? null,
    write: async (address, json) => { records.set(key(address), json); },
    listSlots: async () => ["slot-1"],
  });
  const options = { repository, savedAt: () => "2027-01-01T00:00:00Z", now: () => 0, schedule: () => () => {}, media: { resolve: () => undefined } };
  let { session } = await openPersistentSession(game, options);
  assert.equal(session.needsPlayerName(), true);
  await session.startNewStory(undefined, "Алекс");
  assert.equal(session.needsPlayerName(), false);
  assert.equal(session.getPlayerName(), "Алекс");
  await session.saveSlot("slot-1");
  await session.startNewStory("agreed", "Лев");
  assert.equal(session.getPlayerName(), "Лев");
  ({ session } = await openPersistentSession(game, options));
  assert.equal(session.needsPlayerName(), false);
  assert.equal(session.getPlayerName(), "Лев");
  await session.loadSlot("slot-1");
  assert.equal(session.getPlayerName(), "Алекс");
  await session.startNewStory(undefined, session.defaultPlayerName());
  assert.equal(session.getPlayerName(), "Player");
});


test("full progress reset clears every slot, current, media and read IDs atomically but preserves settings", async () => {
  const root = new URL("./fixtures/game-v1-start-point/", import.meta.url);
  const game = await loadValidatedGamePackage({ readText: path => readFile(new URL(path, root), "utf8") });
  const records = new Map(), key = ({ gameId, kind, slotId }) => JSON.stringify([gameId, kind, slotId]);
  let resetFails = true;
  const unrelated = { gameId: "other_game", kind: "slot", slotId: "slot-1" };
  records.set(key(unrelated), "untouched");
  const repository = createSaveRepository({
    read: async address => records.get(key(address)) ?? null,
    write: async (address, json) => { records.set(key(address), json); },
    listSlots: async gameId => [...records.keys()].map(JSON.parse).filter(([id, kind]) => id === gameId && kind === "slot").map(([, , slotId]) => slotId),
    resetProgress: async (gameId, profileJson, currentJson) => {
      if (resetFails) throw new Error("Injected transaction failure");
      for (const address of [...records.keys()]) if (JSON.parse(address)[0] === gameId) records.delete(address);
      records.set(key({ gameId, kind: "profile" }), profileJson);
      records.set(key({ gameId, kind: "current" }), currentJson);
    },
  });
  const gameId = game.manifest.id;
  const settings = { speed: 2, blur: false, autoReplies: true, showChoiceConsequences: true };
  const old = createInitialStoryState(game, "agreed", "Алекс");
  const time = () => "2027-01-01T00:00:00Z";
  await repository.write(game, { gameId, kind: "profile" },
    createProfileSave(game, { gameId, openedMediaIds: ["park"] }, settings, ["agree_reply", "park_photo"]));
  await repository.write(game, { gameId, kind: "current" }, createCurrentSave(game, old, time()));
  for (const slotId of ["slot-1", "extra-slot"]) await repository.write(game, { gameId, kind: "slot", slotId }, createSlotSave(game, slotId, old, time()));
  const callbacks = [];
  const options = { repository, savedAt: time, now: () => 0, schedule: (_delay, cb) => { callbacks.push(cb); return () => {}; }, media: { resolve: () => undefined } };
  let { session } = await openPersistentSession(game, options);
  session.activate({ screen: "messenger" });
  assert.equal(session.getPlayerName(), "Алекс");
  const before = [...records];
  await assert.rejects(session.resetProgress("Лев"), /Injected transaction failure/);
  assert.deepEqual([...records], before);
  assert.equal(session.getStory().startPointId, "agreed");
  assert.ok(session.isMessageRead("park_photo"));
  assert.deepEqual(session.getCollection().openedMediaIds, ["park"]);
  resetFails = false;
  await session.resetProgress("Лев");
  for (const callback of callbacks) callback();
  await session.flush();
  assert.equal(session.getPlayerName(), "Лев");
  assert.equal(session.getStory().startPointId, undefined);
  assert.equal(session.getStory().cursor.episodeId, "start");
  assert.deepEqual(session.getStory().messages, []);
  assert.deepEqual(session.getSettings(), settings);
  assert.deepEqual(session.getCollection().openedMediaIds, []);
  assert.equal(session.isMessageRead("agree_reply"), false);
  assert.deepEqual(await session.listSlots(), []);
  assert.equal(records.get(key(unrelated)), "untouched");
  ({ session } = await openPersistentSession(game, options));
  assert.equal(session.getPlayerName(), "Лев");
  assert.deepEqual(session.getCollection().openedMediaIds, []);
  assert.deepEqual(session.getSettings(), settings);
  assert.equal(session.isMessageRead("park_photo"), false);
  assert.deepEqual(await session.listSlots(), []);
});
