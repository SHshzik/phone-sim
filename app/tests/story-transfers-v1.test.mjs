import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createCurrentSave, parseSave } from "../src/save-data.ts";
import { advanceEpisode, createInitialStoryState, selectChoice, stepStory } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1-transfers/", import.meta.url);
const savedAt = "2026-12-27T15:00:00Z";
const chat = { screen: "chat", chatId: "planning" };
const transfer = (episode) => episode.commands.at(-1);

function load(edits = {}) {
  return loadValidatedGamePackage({
    async readText(file) {
      const raw = await readFile(new URL(file, fixture), "utf8");
      if (!edits[file]) return raw;
      const data = JSON.parse(raw);
      edits[file](data);
      return JSON.stringify(data);
    },
  });
}

test("loads a two-chapter fork, join and two endings in manifest order", async () => {
  const { chapters } = await load();
  const [start, agreement, discussion, morning, walk, home] = chapters.flatMap(({ episodes }) => episodes);
  assert.equal(transfer(start).then_episode_id, agreement.id);
  assert.equal(transfer(start).else_episode_id, discussion.id);
  assert.equal(transfer(agreement).target_episode_id, morning.id);
  assert.equal(transfer(discussion).target_episode_id, morning.id);
  assert.equal(transfer(morning).then_episode_id, walk.id);
  assert.equal(transfer(morning).else_episode_id, home.id);
  assert.equal(transfer(walk).type, "end_story");
  assert.equal(transfer(home).type, "end_story");
});

test("accepts every comparison operator for its supported types", async () => {
  for (const op of ["eq", "ne", "lt", "lte", "gt", "gte"]) {
    for (const [variable_id, value] of [["trust", -1], ["agreed", false], ["place", "парк"]]) {
      if (op !== "eq" && op !== "ne" && variable_id !== "trust") continue;
      await load({ "start.json": (episode) => { transfer(episode).condition = { variable_id, op, value }; } });
    }
  }
});

test("accepts identical forward targets and an empty target episode", async () => {
  await load({
    "start.json": (episode) => { transfer(episode).else_episode_id = "agreement"; },
    "agreement.json": (episode) => { episode.commands = []; },
  });
});

test("rejects malformed transfers at exact schema pointers", async () => {
  for (const [file, edit, pointer] of [
    ["start.json", (cmd) => { delete cmd.then_episode_id; }, "/then_episode_id"],
    ["start.json", (cmd) => { delete cmd.else_episode_id; }, "/else_episode_id"],
    ["start.json", (cmd) => { cmd.else_episode_id = ["discussion"]; }, "/else_episode_id"],
    ["start.json", (cmd) => { cmd.condition.op = "eval"; }, "/condition/op"],
    ["start.json", (cmd) => { delete cmd.condition.value; }, "/condition/value"],
    ["start.json", (cmd) => { cmd.condition.value = "2"; }, "/condition/value"],
    ["start.json", (cmd) => { cmd.condition.value = 2.5; }, "/condition/value"],
    ["start.json", (cmd) => { cmd.condition.value = Number.MAX_SAFE_INTEGER + 1; }, "/condition/value"],
    ["start.json", (cmd) => { cmd.condition.op = "eq"; cmd.condition.value = {}; }, "/condition/value"],
    ["start.json", (cmd) => { cmd.condition.and = []; }, "/condition/and"],
    ["start.json", (cmd) => { cmd.effects = []; }, "/effects"],
    ["agreement.json", (cmd) => { delete cmd.target_episode_id; }, "/target_episode_id"],
    ["agreement.json", (cmd) => { cmd.delay_ms = 1; }, "/delay_ms"],
    ["ending_walk.json", (cmd) => { cmd.advance_minutes = 1; }, "/advance_minutes"],
  ]) {
    await assert.rejects(load({
      [file]: (episode) => edit(transfer(episode)),
    }), { code: "INVALID_STRUCTURE", file, fieldPath: `/commands/${file === "start.json" ? 1 : 0}${pointer}` });
  }
});

test("reports invalid transfer semantics at exact pointers", async () => {
  for (const [file, edit, code, pointer] of [
    ["start.json", (cmd) => { cmd.condition.variable_id = "missing"; }, "UNKNOWN_VARIABLE", "/condition/variable_id"],
    ["start.json", (cmd) => { cmd.condition.variable_id = "place"; }, "INVALID_VARIABLE_CONDITION", "/condition/op"],
    ["start.json", (cmd) => { cmd.condition.op = "ne"; cmd.condition.value = true; }, "INVALID_VARIABLE_CONDITION", "/condition/value"],
    ["start.json", (cmd) => { cmd.then_episode_id = "missing"; }, "UNKNOWN_EPISODE", "/then_episode_id"],
    ["start.json", (cmd) => { cmd.else_episode_id = "missing"; }, "UNKNOWN_EPISODE", "/else_episode_id"],
    ["start.json", (cmd) => { cmd.then_episode_id = "start"; }, "INVALID_EPISODE_TARGET", "/then_episode_id"],
    ["agreement.json", (cmd) => { cmd.target_episode_id = "missing"; }, "UNKNOWN_EPISODE", "/target_episode_id"],
    ["agreement.json", (cmd) => { cmd.target_episode_id = "start"; }, "INVALID_EPISODE_TARGET", "/target_episode_id"],
    ["start.json", (cmd) => { cmd.id = "reply"; }, "DUPLICATE_ID", "/id"],
  ]) {
    await assert.rejects(load({ [file]: (episode) => edit(transfer(episode)) }), (error) => {
      assert.equal(error.code, "INVALID_SEMANTICS");
      assert.deepEqual(error.errors.map(({ code, file, fieldPath }) => [code, file, fieldPath]),
        [[code, file, `/commands/${file === "start.json" ? 1 : 0}${pointer}`]]);
      return true;
    });
  }
});

test("each transfer must be the final command of its episode", async () => {
  for (const file of ["start.json", "agreement.json", "ending_walk.json"]) {
    await assert.rejects(load({
      [file]: (episode) => episode.commands.push({ id: "after", type: "advance_time", minutes: 1 }),
    }), (error) => {
      assert.equal(error.code, "INVALID_SEMANTICS");
      const [{ code, fieldPath }] = error.errors;
      assert.equal(code, "MISPLACED_STORY_TRANSFER");
      assert.equal(fieldPath, `/commands/${file === "start.json" ? 1 : 0}/type`);
      return true;
    });
  }
});

test("step and restore stop at each unimplemented transfer", async () => {
  for (const startId of ["start", "agreement", "ending_walk"]) {
    const game = await load({ "game.json": (data) => { data.start_episode_id = startId; } });
    let state = createInitialStoryState(game);
    if (startId === "start") state = selectChoice(game, state, state.cursor, "agree").state;
    const rejected = stepStory(game, state, state.cursor);
    assert.deepEqual(rejected, { status: "rejected", reason: "UNSUPPORTED_STORY_TRANSFER", state });
    assert.equal(rejected.state, state);
    assert.equal(advanceEpisode(game, state, startId).reason, "EPISODE_NOT_COMPLETED");
    assert.deepEqual(parseSave(game, "current", JSON.stringify(createCurrentSave(game, state, savedAt))).story, state);

    const finished = { ...state, status: "episode-completed", cursor: { episodeId: startId, commandId: null } };
    assert.equal(advanceEpisode(game, finished, startId).reason, "INVALID_CURSOR");
    const pastTransfer = { ...state, status: "ready", cursor: { episodeId: "ending_home", commandId: "ending" } };
    assert.throws(() => createCurrentSave(game, pastTransfer, savedAt), { code: "INCOMPATIBLE_STORY" });
  }
});

test("phone and scheduler stop without timers or autosaving the transfer", async () => {
  for (const startId of ["start", "agreement", "ending_walk"]) {
    const game = await load({ "game.json": (data) => { data.start_episode_id = startId; } });
    const writes = [];
    const result = await openPersistentSession(game, {
      repository: {
        read: async () => null,
        write: async (_game, address, record) => writes.push({ address, record }),
      },
      savedAt: () => savedAt,
      now: () => 0,
      schedule: () => assert.fail("Unexpected timer"),
    });
    assert.equal(result.status, "ready");
    const { session } = result;
    assert.equal(session.activate({ screen: "messenger" }), true);
    assert.equal(session.activate(chat), true);
    if (startId === "start") {
      assert.equal(session.selectChoice(session.getStory().cursor, "agree"), true);
      assert.equal(session.getStory().variables.trust, 2);
    }
    const before = session.getStory();
    const collection = session.getCollection();
    assert.deepEqual(session.getView().route, { status: "blocked", reason: "UNSUPPORTED_STORY_TRANSFER" });
    assert.equal(session.accelerate(before.cursor), false);
    assert.equal(session.send(before.cursor), false);
    assert.equal(session.activate({ screen: "home" }), true);
    assert.equal(session.activate(chat), true);
    await session.flush();
    assert.equal(session.getStory(), before);
    assert.equal(session.getCollection(), collection);
    assert.equal(writes.length, startId === "start" ? 1 : 0);
    if (startId === "start") {
      assert.equal(writes[0].address.kind, "current");
      assert.deepEqual(writes[0].record.story, before);
      assert.deepEqual(before.cursor, { episodeId: "start", commandId: "route" });
    }
  }
});
