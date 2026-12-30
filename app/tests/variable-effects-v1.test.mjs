import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
import { createCurrentSave, createProfileSave, createSlotSave, parseSave, serializeSave } from "../src/save-data.ts";
import { advanceEpisode, createInitialStoryState, getPendingChoice, getStoryVariable, selectChoice, stepStory } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1-variables/", import.meta.url);
const savedAt = "2026-12-27T15:00:00Z";
const chat = { screen: "chat", chatId: "park_chat" };

function source(edits = {}) {
  const reads = [];
  return {
    reads,
    async readText(path) {
      reads.push(path);
      const raw = await readFile(new URL(path, fixture), "utf8");
      if (!edits[path]) return raw;
      const data = JSON.parse(raw);
      edits[path](data);
      return JSON.stringify(data);
    },
  };
}

test("loads ordered declarations, alternative effects, hints and a standalone command", async () => {
  const input = source();
  const game = await loadValidatedGamePackage(input);
  const read = async (path) => JSON.parse(await readFile(new URL(path, fixture), "utf8"));
  assert.deepEqual(game.variables, await read("variables.json"));
  assert.deepEqual(game.chapters[0].episodes[0], await read("episode.json"));
  assert.deepEqual(input.reads, ["game.json", "characters.json", "chats.json", "variables.json", "episode.json"]);
});

test("reports variable errors in declaration and author order alongside existing ID and reference checks", async () => {
  const input = source({
    "game.json": (data) => {
      data.files.variables = "invalid-variables.json";
      data.chapters[0].episodes[0].file = "invalid-episode.json";
    },
  });
  const firstOption = "/commands/0/options/0/effects";
  await assert.rejects(loadValidatedGamePackage(input), (error) => {
    assert.equal(error.code, "INVALID_SEMANTICS");
    assert.deepEqual(error.errors.map(({ code, file, fieldPath }) => [code, file, fieldPath]), [
      ["DUPLICATE_ID", "invalid-variables.json", "/3/id"],
      ["UNKNOWN_VARIABLE", "invalid-episode.json", `${firstOption}/0/variable_id`],
      ["INVALID_VARIABLE_EFFECT", "invalid-episode.json", `${firstOption}/1/value`],
      ["INVALID_VARIABLE_EFFECT", "invalid-episode.json", `${firstOption}/2/op`],
      ["DUPLICATE_ID", "invalid-episode.json", "/commands/1/id"],
      ["INVALID_VARIABLE_EFFECT", "invalid-episode.json", "/commands/1/effects/0/op"],
      ["DUPLICATE_ID", "invalid-episode.json", "/commands/2/options/0/message_id"],
      ["UNKNOWN_CHAT", "invalid-episode.json", "/commands/2/chat_id"],
    ]);
    return true;
  });
});

const effect = (data) => data.commands[1].options[0].effects[0];
const bonus = (data) => data.commands[2];
const valuePath = "/commands/1/options/0/effects/0/value";
const structuralErrors = [
  ["variables.json", (data) => { delete data[0].initial_value; }, "/0/initial_value"],
  ["variables.json", (data) => { data[0].initial_value = 0; }, "/0/initial_value"],
  ["variables.json", (data) => { data[0].scope = "global"; }, "/0/scope"],
  ["variables.json", (data) => { data[1].initial_value = 0.5; }, "/1/initial_value"],
  ["variables.json", (data) => { data[1].initial_value = Number.MIN_SAFE_INTEGER - 1; }, "/1/initial_value"],
  ["variables.json", (data) => { data[2].initial_value = false; }, "/2/initial_value"],
  ["episode.json", (data) => { effect(data).op = "eval"; }, "/commands/1/options/0/effects/0/op"],
  ["episode.json", (data) => { delete effect(data).value; }, valuePath],
  ["episode.json", (data) => { effect(data).value = {}; }, valuePath],
  ["episode.json", (data) => { effect(data).value = Number.MAX_SAFE_INTEGER + 1; }, valuePath],
  ["episode.json", (data) => { bonus(data).effects[0].value = "1"; }, "/commands/2/effects/0/value"],
  ["episode.json", (data) => { bonus(data).effects = []; }, "/commands/2/effects"],
  ["episode.json", (data) => { bonus(data).chat_id = "park_chat"; }, "/commands/2/chat_id"],
  ["episode.json", (data) => { data.commands[1].options[0].consequence_hint = "  "; }, "/commands/1/options/0/consequence_hint"],
];

test("rejects malformed types, numbers, commands and hints at the exact field", async () => {
  for (const [file, edit, fieldPath] of structuralErrors) {
    await assert.rejects(loadValidatedGamePackage(source({ [file]: edit })), {
      code: "INVALID_STRUCTURE", file, fieldPath,
    });
  }
  const input = source();
  await assert.rejects(loadValidatedGamePackage({
    async readText(path) {
      const raw = await input.readText(path);
      return path === "variables.json" ? raw.replace("-2", "1e400") : raw;
    },
  }), { code: "INVALID_STRUCTURE", file: "variables.json", fieldPath: "/1/initial_value" });
});

test("rejects unsafe registry paths before reading any referenced files", async () => {
  for (const path of ["../variables.json", "vars/./v.json", "/variables.json", "https://example.test/vars.json",
    "vars%2fv.json", "vars.json?query", "vars.json#fragment", "vars\\v.json", "vars//v.json"]) {
    const input = source({ "game.json": (data) => { data.files.variables = path; } });
    await assert.rejects(loadValidatedGamePackage(input),
      { code: "INVALID_PATH", file: "game.json", fieldPath: "/files/variables" });
    assert.deepEqual(input.reads, ["game.json"]);
  }
});

test("loads an omitted registry as empty and reads old saves after adding declarations alone", async () => {
  const legacy = new URL("./fixtures/game-v1/", import.meta.url);
  const oldGame = await loadValidatedGamePackage({ readText: (path) => readFile(new URL(path, legacy), "utf8") });
  assert.deepEqual(oldGame.variables, []);
  const state = createInitialStoryState(oldGame);
  const next = stepStory(oldGame, state, state.cursor).state;
  const save = createCurrentSave(oldGame, next, savedAt);
  const changed = await loadValidatedGamePackage({
    async readText(path) {
      if (path === "variables.json") return readFile(new URL(path, fixture), "utf8");
      const raw = await readFile(new URL(path, legacy), "utf8");
      if (path !== "game.json") return raw;
      const manifest = JSON.parse(raw);
      manifest.files.variables = "variables.json";
      return JSON.stringify(manifest);
    },
  });
  const legacySave = JSON.parse(serializeSave(oldGame, save));
  delete legacySave.story.variables;
  assert.deepEqual(parseSave(oldGame, "current", JSON.stringify(legacySave)), save);
  assert.deepEqual(parseSave(changed, "current", JSON.stringify(legacySave)).story.variables,
    { agreed: false, trust: -2, place: "" });
});

const initial = { agreed: false, trust: -2, place: "" };
const accepted = { agreed: true, trust: 1, place: "Парк" };
const overflowEffects = [
  { op: "set", variable_id: "place", value: "Площадь" },
  { op: "set", variable_id: "trust", value: Number.MAX_SAFE_INTEGER },
  { op: "add", variable_id: "trust", value: 1 },
];

function applied(result) {
  assert.equal(result.status, "applied", result.reason);
  return result.state;
}

function rejected(result, state, reason) {
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, reason);
  assert.strictEqual(result.state, state);
}

test("applies only the selected alternative in order and advances each step exactly once", async () => {
  const game = await loadValidatedGamePackage(source({
    "variables.json": (variables) => variables.push({ id: "constructor", type: "string", initial_value: "Автор" }),
    "episode.json": ({ commands }) => { commands[1].advance_minutes = 2; },
  }));
  const start = createInitialStoryState(game);
  assert.deepEqual(start.variables, { ...initial, constructor: "Автор" });
  assert.equal(getStoryVariable(start, "constructor"), "Автор");
  for (const id of ["toString", "__proto__", "missing"]) assert.equal(getStoryVariable(start, id), undefined);
  const waiting = applied(selectChoice(game, start, start.cursor, "reply"));
  assert.equal(getPendingChoice(game, waiting).options[0].consequence_hint, "Договорённость о встрече");

  for (const [option, variables] of [["yes", accepted], ["later", { ...initial, trust: -3 }], ["maybe", initial]]) {
    const next = applied(selectChoice(game, waiting, waiting.cursor, option));
    assert.deepEqual(next.variables, { ...variables, constructor: "Автор" });
    assert.equal(next.messages.at(-1).message_id, `plans_${option}`);
    assert.equal(Object.keys(next.messages.at(-1)).length, 5);
    assert.equal(next.storyMinutes, waiting.storyMinutes + 2);
    rejected(selectChoice(game, next, waiting.cursor, option), next, "STALE_CURSOR");
    const complete = applied(stepStory(game, next, next.cursor));
    assert.deepEqual(complete.variables, { ...next.variables, trust: variables.trust + 1 });
    assert.equal(complete.status, "episode-completed");
    assert.equal(complete.storyMinutes, next.storyMinutes);
    assert.equal(complete.messages, next.messages);
    assert.equal(complete.availableChatIds, next.availableChatIds);
    rejected(stepStory(game, complete, next.cursor), complete, "EPISODE_COMPLETED");
    assert.deepEqual(applied(advanceEpisode(game, complete, complete.cursor.episodeId)).variables, complete.variables);
  }
  assert.deepEqual(waiting.variables, start.variables);
});

test("rejects overflow, a damaged effect, wrong variable values and stale requests atomically", async () => {
  const game = await loadValidatedGamePackage(source({
    "episode.json": ({ commands }) => {
      commands[1].options[0].effects = overflowEffects;
      commands[1].advance_minutes = 10;
      commands[2].effects = [
        { op: "set", variable_id: "agreed", value: true },
        { op: "set", variable_id: "trust", value: Number.MIN_SAFE_INTEGER },
        { op: "add", variable_id: "trust", value: -1 },
      ];
    },
  }));
  const start = createInitialStoryState(game);
  const waiting = applied(selectChoice(game, start, start.cursor, "reply"));
  rejected(selectChoice(game, waiting, waiting.cursor, "yes"), waiting, "VARIABLE_OVERFLOW");
  rejected(selectChoice(game, waiting, start.cursor, "maybe"), waiting, "STALE_CURSOR");
  rejected(selectChoice(game, waiting, waiting.cursor, "unknown"), waiting, "UNKNOWN_OPTION");
  const next = applied(selectChoice(game, waiting, waiting.cursor, "maybe"));
  rejected(stepStory(game, next, next.cursor), next, "VARIABLE_OVERFLOW");
  const invalid = { ...next, variables: { ...next.variables, trust: "1" } };
  rejected(stepStory(game, invalid, invalid.cursor), invalid, "INVALID_CURSOR");
  const { commands } = game.chapters[0].episodes[0];
  commands[2].effects[1].variable_id = "__proto__";
  rejected(stepStory(game, next, next.cursor), next, "INVALID_VARIABLE_EFFECT");
  assert.deepEqual(next.variables, initial);
  assert.deepEqual(waiting.variables, initial);
});

test("validates current and slot values against the actual executed choice and legacy prefix", async () => {
  const game = await loadValidatedGamePackage(source());
  const start = createInitialStoryState(game);
  const waiting = applied(selectChoice(game, start, start.cursor, "reply"));
  const later = applied(selectChoice(game, waiting, waiting.cursor, "later"));
  const after = applied(stepStory(game, later, later.cursor));
  for (const state of [start, waiting, later, after]) {
    const current = createCurrentSave(game, state, savedAt);
    const slot = createSlotSave(game, "slot-1", state, savedAt);
    for (const save of [current, slot]) {
      assert.deepEqual(parseSave(game, save.kind, serializeSave(game, save)), save);
    }
  }

  for (const state of [waiting, applied(selectChoice(game, waiting, waiting.cursor, "maybe"))]) {
    const legacy = JSON.parse(serializeSave(game, createCurrentSave(game, state, savedAt)));
    delete legacy.story.variables;
    assert.deepEqual(parseSave(game, "current", JSON.stringify(legacy)).story, state);
  }
  for (const state of [later, after]) {
    const save = createCurrentSave(game, state, savedAt);
    for (const { variables, ...story } of [
      state,
      { ...state, variables: null },
      { ...state, variables: [] },
      { ...state, variables: accepted },
      { ...state, variables: { agreed: false, trust: state.variables.trust } },
      { ...state, variables: { ...state.variables, extra: false } },
      { ...state, variables: { ...state.variables, trust: String(state.variables.trust) } },
    ]) {
      if (variables !== state.variables) story.variables = variables;
      assert.throws(() => parseSave(game, "current", JSON.stringify({ ...save, story })), { code: "INCOMPATIBLE_STORY" });
    }
  }
});

function memorySession(game, { media, profile } = {}) {
  const files = new Map(profile ? [["profile", serializeSave(game, profile)]] : []);
  const writes = [];
  const timers = new Map();
  const addressKey = ({ kind, slotId }) => slotId ?? kind;
  const repository = createSaveRepository({
    async read(address) { return files.get(addressKey(address)) ?? null; },
    async write(address, json) {
      files.set(addressKey(address), json);
      writes.push(JSON.parse(json));
    },
  });
  let now = 0;
  return {
    files, writes, timers,
    async open() {
      const result = await openPersistentSession(game, {
        repository, media, savedAt: () => savedAt, now: () => now,
        schedule(delay, callback) {
          timers.set(callback, delay);
          return () => timers.delete(callback);
        },
      });
      assert.equal(result.status, "ready", result.error?.message);
      return result.session;
    },
    tick(delay = 0) {
      assert.equal(timers.size, 1);
      const [[callback, scheduledDelay]] = timers;
      assert.equal(scheduledDelay, delay);
      timers.delete(callback);
      now += delay;
      callback();
      return callback;
    },
  };
}

test("runs control ticks in the story context, resumes a saved choice and keeps the later gallery on slot load", async () => {
  const game = await loadValidatedGamePackage({
    readText(path) {
      if (path === "media.json") {
        return JSON.stringify([{ id: "park", kind: "image", path: "media/park.png" }]);
      }
      if (path === "earlier.json") {
        return JSON.stringify({ id: "earlier", commands: [{
          id: "skip", type: "update_variables", effects: [{ op: "set", variable_id: "trust", value: 100 }],
        }] });
      }
      if (path === "finale.json") {
        return JSON.stringify({ id: "finale", commands: [{
          id: "photo", type: "message", message_id: "park_photo", chat_id: "friends",
          sender_id: "mira", media_id: "park", delay_ms: 20,
        }] });
      }
      return source({
        "game.json": (data) => {
          data.files.media = "media.json";
          data.chapters.unshift({ id: "earlier", episodes: [{ id: "earlier", file: "earlier.json" }] });
          data.chapters.push({ id: "last", episodes: [{ id: "finale", file: "finale.json" }] });
        },
        "chats.json": (chats) => chats.push({ id: "friends", title: "Друзья", member_ids: ["player", "mira"] }),
        "episode.json": ({ commands }) => {
          const bonus = commands[2];
          commands[1].advance_minutes = 2;
          commands.unshift({ ...bonus, id: "bootstrap" });
        },
      }).readText(path);
    },
  });
  const media = await prepareGameMedia(game, {
    find: (path) => ({ url: `/fixture/${path}`, readBytes: () => readFile(new URL(`./fixtures/game-v1-media/${path}`, import.meta.url)) }),
  });
  const run = memorySession(game, { media });
  const play = await run.open();
  const start = play.getStory();
  assert.deepEqual(start.variables, initial);
  assert.equal(start.cursor.episodeId, "variables");
  assert.equal(run.timers.size, 0);
  play.activate(chat);
  assert.equal(run.timers.size, 0);
  play.activate({ screen: "messenger" });
  const [cancelledBootstrap] = run.timers.keys();
  play.activate({ screen: "gallery" });
  cancelledBootstrap();
  await play.flush();
  assert.equal(run.writes.length, 0);
  play.activate({ screen: "messenger" });
  const bootstrap = run.tick();
  bootstrap();
  await play.flush();
  assert.equal(run.writes.length, 1);
  assert.deepEqual(run.writes[0].story.variables, { ...initial, trust: -1 });
  assert.deepEqual(run.writes[0].story.messages, []);
  assert.equal(run.writes[0].story.storyMinutes, start.storyMinutes);

  play.activate(chat);
  assert.equal(play.selectChoice(play.getStory().cursor, "reply"), true);
  await play.saveSlot("slot-1");
  const earlier = play.getStory();
  const resumed = await run.open();
  assert.deepEqual(resumed.getStory(), earlier);
  resumed.activate(chat);
  assert.equal(run.timers.size, 0);
  assert.equal(resumed.getView().choice.options.length, 3);
  assert.equal(resumed.selectChoice(earlier.cursor, "yes"), true);
  const chosen = resumed.getStory();
  assert.deepEqual(chosen.variables, accepted);
  assert.equal(chosen.storyMinutes, earlier.storyMinutes + 2);
  assert.equal(resumed.selectChoice(earlier.cursor, "yes"), false);

  const friends = { screen: "chat", chatId: "friends" };
  for (const screen of [friends, ...["home", "settings", "gallery", "blocked", "messenger"].map((screen) => ({ screen }))]) {
    resumed.activate(chat);
    const [cancelled] = run.timers.keys();
    resumed.activate(screen);
    assert.equal(run.timers.size, 0);
    cancelled();
    assert.equal(resumed.getStory(), chosen);
  }
  await resumed.flush();
  assert.equal(run.writes.filter(({ kind }) => kind === "current").length, 3);
  assert.deepEqual(run.writes.filter(({ kind }) => kind === "current").at(-1).story, chosen);
  resumed.activate(chat);
  run.tick();
  const afterBonus = resumed.getStory();
  assert.deepEqual(afterBonus.variables, { ...accepted, trust: 2 });
  assert.deepEqual(afterBonus.messages, chosen.messages);
  assert.equal(afterBonus.storyMinutes, chosen.storyMinutes);
  assert.deepEqual(resumed.getCollection().openedMediaIds, []);
  run.tick();
  assert.equal(resumed.getStory().cursor.episodeId, "finale");
  assert.equal(run.timers.size, 0);
  resumed.activate(friends);
  run.tick(20);
  assert.deepEqual(resumed.getStory().variables, afterBonus.variables);
  assert.deepEqual(resumed.getCollection().openedMediaIds, ["park"]);
  const settings = { speed: 2, autoReplies: true, blur: false, showChoiceConsequences: false };
  resumed.setSettings(settings);
  resumed.activate({ screen: "settings" });
  await resumed.saveSlot("slot-2");
  const slot = run.files.get("slot-2");
  const afterRestart = await run.open();
  assert.deepEqual(afterRestart.getStory(), resumed.getStory());
  assert.deepEqual(afterRestart.getCollection().openedMediaIds, ["park"]);
  await resumed.loadSlot("slot-1");
  assert.deepEqual(resumed.getStory(), earlier);
  assert.deepEqual(resumed.getCollection().openedMediaIds, ["park"]);
  assert.deepEqual(resumed.getSettings(), settings);
  await resumed.startNewStory();
  assert.deepEqual(resumed.getStory(), start);
  assert.deepEqual(resumed.getCollection().openedMediaIds, ["park"]);
  assert.deepEqual(resumed.getSettings(), settings);
  assert.equal(run.files.get("slot-2"), slot);
  assert.equal("variables" in JSON.parse(run.files.get("profile")), false);
});

test("uses the same effects for manual and automatic single replies and ignores cancelled ticks", async () => {
  const game = await loadValidatedGamePackage(source({
    "episode.json": ({ commands }) => {
      commands.shift();
      commands[0].options.splice(1);
      commands[0].advance_minutes = 2;
    },
  }));
  const profile = createProfileSave(game, undefined, { speed: 1, autoReplies: true, blur: true, showChoiceConsequences: false });
  const run = memorySession(game, { profile });
  const play = await run.open();
  const waiting = play.getStory();
  play.activate(chat);
  const [cancelled] = run.timers.keys();
  play.activate({ screen: "home" });
  cancelled();
  assert.equal(play.getStory(), waiting);
  await play.flush();
  assert.equal(run.writes.length, 0);
  play.activate(chat);
  const tick = run.tick();
  tick();
  const expected = applied(selectChoice(game, waiting, waiting.cursor, "yes"));
  assert.deepEqual(play.getStory(), expected);
  await play.flush();
  assert.deepEqual(run.writes.map(({ kind }) => kind), ["profile", "current"]);
  assert.deepEqual(run.writes[0].readMessageIds, ["plans_yes"]);
  assert.deepEqual(run.writes[1].story, expected);
  assert.equal(run.timers.size, 1);
});

for (const kind of ["choice", "update_variables"]) {
  test(`rejected ${kind} tick leaves no new save and does not retry itself`, async () => {
    const game = await loadValidatedGamePackage(source({
      "episode.json": ({ commands }) => {
        if (kind === "choice") {
          commands.splice(0, 1);
          commands[0].options.splice(1);
          commands[0].options[0].effects = overflowEffects;
          commands[0].advance_minutes = 2;
        } else {
          commands.splice(0, 2);
          commands[0].effects = overflowEffects;
        }
      },
    }));
    const profile = createProfileSave(game, undefined, { speed: 1, autoReplies: true, blur: true, showChoiceConsequences: false });
    const run = memorySession(game, { profile });
    const play = await run.open();
    const before = play.getStory();
    play.activate(kind === "choice" ? chat : { screen: "messenger" });
    const tick = run.tick();
    tick();
    assert.equal(play.getRejection(), "VARIABLE_OVERFLOW");
    assert.equal(play.getStory(), before);
    assert.deepEqual(getPendingChoice(game, before)?.options.map(({ id }) => id), kind === "choice" ? ["yes"] : undefined);
    assert.equal(run.timers.size, 0);
    await play.flush();
    assert.equal(run.writes.length, 0);
    assert.equal(run.files.has("current"), false);
  });
}
