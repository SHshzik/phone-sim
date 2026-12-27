import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
import { createCurrentSave, createProfileSave, parseSave, serializeSave } from "../src/save-data.ts";
import { createInitialStoryState, selectChoice, stepStory } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1-variables/", import.meta.url);
const savedAt = "2026-12-27T15:00:00Z";
const chat = { screen: "chat", chatId: "park_chat" };
const blocked = "UNSUPPORTED_VARIABLE_EFFECTS";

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
  assert.deepEqual(parseSave(changed, "current", serializeSave(oldGame, save)), save);
});

for (const target of ["multi-option choice", "auto-reply choice", "standalone command"]) {
  test(`stops at a ${target} without partial execution, pending timers or autosave`, async () => {
    const game = await loadValidatedGamePackage(source({
      "episode.json": ({ commands }) => {
        commands[0].options[0].consequence_hint = "Обычное приветствие";
        commands[0].options[0].effects = [];
        commands[1].advance_minutes = 2;
        if (target === "auto-reply choice") commands[1].options.splice(1);
        if (target === "standalone command") commands.splice(1, 1);
      },
    }));
    const timers = new Set();
    const writes = [];
    const profile = createProfileSave(game, undefined, { speed: 1, autoReplies: true, blur: true });
    const repository = createSaveRepository({
      async read({ kind }) { return kind === "profile" ? serializeSave(game, profile) : null; },
      async write(address, json) { writes.push({ kind: address.kind, record: JSON.parse(json) }); },
    });
    const result = await openPersistentSession(game, {
      repository, savedAt: () => savedAt, now: () => 0,
      schedule(delay, callback) {
        assert.equal(delay, 0);
        timers.add(callback);
        return () => timers.delete(callback);
      },
    });
    assert.equal(result.status, "ready", result.error?.message);
    const play = result.session;
    play.activate(chat);
    assert.equal(timers.size, 1);
    const [tick] = timers;
    timers.delete(tick);
    tick();
    const waiting = play.getStory();
    assert.equal(waiting.cursor.commandId, target === "standalone command" ? "trust_bonus" : "plans");
    assert.equal(timers.size, 0);
    assert.deepEqual(waiting.messages.map(({ text }) => text), ["Привет!"]);
    assert.deepEqual(play.getView().route, { status: "blocked", reason: blocked });
    assert.equal(play.getView().choice, undefined);
    await play.flush();
    assert.deepEqual(writes.map(({ kind, record }) => [kind, record.story]), [["current", waiting]]);
    assert.equal(stepStory(game, waiting, waiting.cursor).reason, blocked);
    assert.equal(play.accelerate(waiting.cursor), false);
    assert.equal(play.send(waiting.cursor), false);
    if (target !== "standalone command") {
      for (const { id } of game.chapters[0].episodes[0].commands[1].options) {
        assert.deepEqual(selectChoice(game, waiting, waiting.cursor, id), {
          status: "rejected", reason: blocked, state: waiting,
        });
        assert.equal(play.selectChoice(waiting.cursor, id), false);
        assert.equal(play.getRejection(), blocked);
      }
    }
    play.activate({ screen: "messenger" });
    play.activate(chat);
    tick();
    await play.flush();
    assert.equal(timers.size, 0);
    assert.equal(play.getStory(), waiting);
    assert.equal(writes.length, 1);

    const passed = { ...waiting, status: "episode-completed", cursor: { ...waiting.cursor, commandId: null } };
    if (target === "standalone command") {
      assert.throws(() => createCurrentSave(game, passed, savedAt), { code: "INCOMPATIBLE_STORY" });
    } else {
      const skipped = { ...waiting, cursor: { ...waiting.cursor, commandId: "trust_bonus" },
        storyMinutes: waiting.storyMinutes + 2,
        messages: [...waiting.messages, { message_id: "plans_yes", chat_id: "park_chat", sender_id: "player",
          text: "Встретимся в парке.", sentAtMinutes: waiting.storyMinutes + 2 }] };
      assert.throws(() => createCurrentSave(game, skipped, savedAt), { code: "INCOMPATIBLE_STORY" });
    }
  });
}
