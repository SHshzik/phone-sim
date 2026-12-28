import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createCurrentSave, createSlotSave, parseSave, serializeSave } from "../src/save-data.ts";
import { advanceEpisode, createInitialStoryState, getStoryEnding, isValidStoryState, selectChoice, stepStory } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1-transfers/", import.meta.url);
const savedAt = "2026-12-27T15:00:00Z";
const chat = { screen: "chat", chatId: "planning" };
const transfer = (episode) => episode.commands.at(-1);
const transferIndex = { "start.json": 1, "agreement.json": 3, "ending_walk.json": 0 };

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
    }), { code: "INVALID_STRUCTURE", file, fieldPath: `/commands/${transferIndex[file]}${pointer}` });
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
        [[code, file, `/commands/${transferIndex[file]}${pointer}`]]);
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
      assert.equal(fieldPath, `/commands/${transferIndex[file]}/type`);
      return true;
    });
  }
});

function applied(result) {
  assert.equal(result.status, "applied", result.reason);
  return result.state;
}

function step(game, state) {
  return applied(stepStory(game, state, state.cursor));
}

function assertRejected(result, original, reason) {
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, reason);
  assert.equal(result.state, original);
}

function checkRoundTrip(game, state) {
  for (const record of [createCurrentSave(game, state, savedAt), createSlotSave(game, "test", state, savedAt)]) {
    assert.deepEqual(parseSave(game, record.kind, serializeSave(game, record)), record);
  }
}

test("conditions use exact typed comparisons, including equality boundaries", async () => {
  for (const [variable_id, op, value, expected] of [
    ["trust", "eq", 0, true], ["trust", "ne", 0, false],
    ["trust", "lt", 0, false], ["trust", "lt", 1, true],
    ["trust", "lte", 0, true], ["trust", "lte", -1, false],
    ["trust", "gt", 0, false], ["trust", "gt", -1, true],
    ["trust", "gte", 0, true], ["trust", "gte", 1, false],
    ["agreed", "eq", false, true], ["agreed", "ne", false, false],
    ["place", "eq", "парк", false], ["place", "ne", "парк", true],
    ["place", "eq", "Парк", true], ["place", "ne", "Парк", false],
  ]) {
    const game = await load({
      "start.json": (episode) => { transfer(episode).condition = { variable_id, op, value }; },
    });
    let state = createInitialStoryState(game);
    state = applied(selectChoice(game, state, state.cursor, "discuss"));
    assert.equal(step(game, state).cursor.episodeId, expected ? "agreement" : "discussion");
  }
});

test("both choices take distinct paths through a join and one explicit ending each", async () => {
  const game = await load();
  for (const [option, via, outcome, minutes, messages, chats] of [
    ["agree", "agreement", "ending_walk", 544, ["agree_reply", "park_photo"], ["planning", "walk"]],
    ["discuss", "discussion", "ending_home", 548, ["discuss_reply", "discuss_plan"], ["planning"]],
  ]) {
    let state = createInitialStoryState(game);
    const before = applied(selectChoice(game, state, state.cursor, option));
    checkRoundTrip(game, before);
    state = step(game, before);
    assert.deepEqual(state.visitedEpisodeIds, ["start", via]);
    for (const field of ["messages", "variables", "availableChatIds", "storyMinutes"]) {
      assert.equal(state[field], before[field]);
    }
    assertRejected(stepStory(game, state, before.cursor), state, "STALE_CURSOR");
    assertRejected(advanceEpisode(game, state, via), state, "EPISODE_NOT_COMPLETED");
    checkRoundTrip(game, state);

    while (state.cursor.commandId !== "join") {
      state = step(game, state);
      checkRoundTrip(game, state);
    }
    state = step(game, state);
    assert.deepEqual(state.visitedEpisodeIds, ["start", via, "next_morning"]);
    assert.equal(state.variables.trust, 0);
    checkRoundTrip(game, state);
    state = step(game, state);
    assert.equal(state.cursor.episodeId, outcome);
    checkRoundTrip(game, state);
    const endingCursor = state.cursor;
    state = step(game, state);
    assert.equal(state.status, "story-completed");
    assert.deepEqual(state.visitedEpisodeIds, ["start", via, "next_morning", outcome]);
    assert.deepEqual(getStoryEnding(game, state), endingCursor);
    assert.deepEqual(state.messages.map(({ message_id }) => message_id), messages);
    assert.deepEqual(state.availableChatIds, chats);
    assert.equal(state.storyMinutes, minutes);
    assert.equal(state.variables.agreed, option === "agree");
    checkRoundTrip(game, state);
    assertRejected(stepStory(game, state, endingCursor), state, "STORY_COMPLETED");
    assertRejected(selectChoice(game, state, endingCursor, option), state, "STORY_COMPLETED");
    assertRejected(advanceEpisode(game, state, outcome), state, "STORY_COMPLETED");
  }
});

test("entering an empty episode needs a separate fallthrough step", async () => {
  const game = await load({ "agreement.json": (episode) => { episode.commands = []; } });
  let state = createInitialStoryState(game);
  state = applied(selectChoice(game, state, state.cursor, "agree"));
  state = step(game, state);
  assert.deepEqual(state.cursor, { episodeId: "agreement", commandId: null });
  assert.equal(state.status, "episode-completed");
  checkRoundTrip(game, state);
  state = applied(advanceEpisode(game, state, "agreement"));
  assert.equal(state.cursor.episodeId, "discussion");
  assert.deepEqual(state.visitedEpisodeIds, ["start", "agreement", "discussion"]);
  checkRoundTrip(game, state);
});

test("execution refuses invalid operands, misplaced commands and invalid targets", async () => {
  for (const [mutate, reason] of [
    [(cmd) => { cmd.condition.value = "2"; }, "INVALID_VARIABLE_CONDITION"],
    [(cmd) => { cmd.condition.op = "eval"; }, "INVALID_VARIABLE_CONDITION"],
    [(cmd) => { cmd.condition.variable_id = "missing"; }, "INVALID_VARIABLE_CONDITION"],
    [(cmd) => { cmd.condition.value = Number.MAX_SAFE_INTEGER + 1; }, "INVALID_VARIABLE_CONDITION"],
    [(cmd) => { cmd.then_episode_id = "start"; }, "INVALID_STORY_TRANSFER"],
    [(cmd) => { cmd.then_episode_id = "missing"; }, "INVALID_STORY_TRANSFER"],
    [(_cmd, commands) => commands.push({ id: "after", type: "advance_time", minutes: 1 }), "INVALID_STORY_TRANSFER"],
  ]) {
    const game = await load();
    let state = createInitialStoryState(game);
    state = applied(selectChoice(game, state, state.cursor, "agree"));
    const { commands } = game.chapters[0].episodes[0];
    mutate(commands.at(-1), commands);
    assertRejected(stepStory(game, state, state.cursor), state, reason);
  }
  const game = await load();
  let state = createInitialStoryState(game);
  state = step(game, applied(selectChoice(game, state, state.cursor, "discuss")));
  while (state.cursor.commandId !== "join") state = step(game, state);
  transfer(game.chapters[0].episodes[2]).target_episode_id = "agreement";
  assertRejected(stepStory(game, state, state.cursor), state, "INVALID_STORY_TRANSFER");
});

test("legacy linear snapshots can reach a pending transfer, but cannot claim to have crossed it", async () => {
  const game = await load();
  const initial = createInitialStoryState(game);
  const old = createCurrentSave(game, initial, savedAt);
  const snapshot = structuredClone(old);
  delete snapshot.story.variables;
  delete snapshot.story.visitedEpisodeIds;
  assert.deepEqual(parseSave(game, "current", JSON.stringify(snapshot)), old);

  const before = applied(selectChoice(game, initial, initial.cursor, "agree"));
  const preTransfer = structuredClone(createCurrentSave(game, before, savedAt));
  delete preTransfer.story.visitedEpisodeIds;
  assert.deepEqual(parseSave(game, "current", JSON.stringify(preTransfer)).story, before);
  const postTransfer = structuredClone(createCurrentSave(game, step(game, before), savedAt));
  delete postTransfer.story.visitedEpisodeIds;
  assert.throws(() => parseSave(game, "current", JSON.stringify(postTransfer)), { code: "INCOMPATIBLE_STORY" });
});

test("replay rejects forged paths, boundaries, selected answers and branch effects", async () => {
  const game = await load();
  let state = createInitialStoryState(game);
  state = applied(selectChoice(game, state, state.cursor, "agree"));
  while (state.status !== "story-completed") state = step(game, state);
  const final = createCurrentSave(game, state, savedAt);
  for (const mutate of [
    (s) => { s.visitedEpisodeIds = null; },
    (s) => { s.visitedEpisodeIds = ["start", "next_morning", "ending_walk"]; },
    (s) => { s.visitedEpisodeIds[1] = "discussion"; },
    (s) => { s.visitedEpisodeIds.splice(2, 0, "agreement"); },
    (s) => { s.visitedEpisodeIds.splice(2, 0, "start"); },
    (s) => { s.visitedEpisodeIds.push("ending_home"); s.cursor.episodeId = "ending_home"; },
    (s) => { s.cursor.episodeId = "ending_home"; s.visitedEpisodeIds[3] = "ending_home"; },
    (s) => { s.status = "episode-completed"; },
    (s) => { s.cursor.commandId = "ending"; },
    (s) => { s.variables.agreed = false; },
    (s) => { s.storyMinutes += 8; },
    (s) => { s.availableChatIds.pop(); },
    (s) => { s.messages[0].message_id = "discuss_reply"; s.messages[0].text = "Давай обсудим"; },
    (s) => { s.messages[1].media_id = undefined; },
    (s) => { s.messages.push({ ...s.messages[1], message_id: "discuss_plan", chat_id: "planning" }); },
  ]) {
    const forged = structuredClone(final);
    mutate(forged.story);
    assert.equal(isValidStoryState(game, forged.story), false);
    assert.throws(() => parseSave(game, "current", JSON.stringify(forged)), { code: "INCOMPATIBLE_STORY" });
  }
});

function fakeClock() {
  let now = 0;
  const timers = new Map();
  return {
    timers,
    now: () => now,
    schedule(delay, callback) {
      timers.set(callback, now + delay);
      return () => timers.delete(callback);
    },
    tick(delta = 0) {
      now += delta;
      for (const [callback, due] of [...timers]) {
        if (due <= now && timers.delete(callback)) callback();
      }
    },
  };
}

function memoryRepository() {
  const files = new Map();
  const writes = [];
  const key = ({ kind, slotId }) => slotId ?? kind;
  const repository = createSaveRepository({
    read: async (address) => files.get(key(address)) ?? null,
    write: async (address, json) => {
      writes.push(JSON.parse(json));
      files.set(key(address), json);
    },
    listSlots: async () => [],
  });
  return { files, writes, repository };
}

async function open(game, storage, reportRejection) {
  const clock = fakeClock();
  const media = await prepareGameMedia(game, {
    find: (path) => ({ url: `/fixture/${path}`, readBytes: () => readFile(new URL(path, fixture)) }),
  });
  const result = await openPersistentSession(game, {
    ...clock, repository: storage.repository, media, savedAt: () => savedAt, reportRejection,
  });
  assert.equal(result.status, "ready", result.error?.message);
  return { session: result.session, clock };
}

test("bootstrap terminator waits for the messenger and rejects a stale or failed tick without saves", async () => {
  const game = await load({
    "game.json": (manifest) => { manifest.start_episode_id = "next_morning"; },
  });
  const storage = memoryRepository();
  const rejections = [];
  const { session, clock } = await open(game, storage, (reason) => rejections.push(reason));
  const before = session.getStory();
  assert.equal(clock.timers.size, 0);
  session.activate(chat);
  assert.equal(clock.timers.size, 0);
  session.activate({ screen: "messenger" });
  assert.deepEqual([...clock.timers.values()], [0]);
  const [cancelled] = clock.timers.keys();
  session.activate({ screen: "gallery" });
  cancelled();
  assert.equal(session.getStory(), before);
  assert.equal(clock.timers.size, 0);

  const condition = transfer(game.chapters[1].episodes[0]).condition;
  condition.value = 1;
  session.activate({ screen: "messenger" });
  clock.tick();
  clock.tick(1000);
  await session.flush();
  assert.equal(session.getStory(), before);
  assert.deepEqual(rejections, ["INVALID_VARIABLE_CONDITION"]);
  assert.equal(clock.timers.size, 0);
  assert.deepEqual(storage.writes, []);

  condition.value = true;
  const restarted = await open(game, storage);
  restarted.session.activate({ screen: "messenger" });
  restarted.clock.tick();
  assert.equal(restarted.session.getStory().cursor.episodeId, "ending_home");
  assert.equal(restarted.session.getStory().status, "ready");
  restarted.session.activate({ screen: "home" });
  restarted.clock.tick(1000);
  assert.equal(restarted.session.getStory().status, "ready");
  restarted.session.activate({ screen: "messenger" });
  restarted.clock.tick();
  await restarted.session.flush();
  assert.equal(restarted.session.getStory().status, "story-completed");
});

test("persistent playback saves transfers and endings, respects the target chat and reloads an alternate path", async () => {
  const game = await load();
  const storage = memoryRepository();
  const first = await open(game, storage);
  const walk = { screen: "chat", chatId: "walk" };
  first.session.setSettings({ speed: 1, autoReplies: true, blur: false, showChoiceConsequences: false });
  await first.session.saveSlot("before-choice");
  first.session.activate(chat);
  assert.equal(first.clock.timers.size, 0, "multiple replies require a manual choice");
  assert.equal(first.session.selectChoice(first.session.getStory().cursor, "agree"), true);
  await first.session.flush();
  assert.equal(JSON.parse(storage.files.get("current")).story.cursor.commandId, "route");
  const [staleBranch] = first.clock.timers.keys();
  first.session.activate({ screen: "messenger" });
  staleBranch();
  first.clock.tick();
  assert.equal(first.session.getStory().cursor.commandId, "route");

  first.session.activate(chat);
  first.clock.tick();
  await first.session.flush();
  const afterBranch = first.session.getStory();
  assert.deepEqual(afterBranch.visitedEpisodeIds, ["start", "agreement"]);
  assert.deepEqual(JSON.parse(storage.files.get("current")).story, afterBranch);
  assert.deepEqual(afterBranch.messages.map(({ message_id }) => message_id), ["agree_reply"]);
  assert.deepEqual(first.session.getCollection().openedMediaIds, []);

  // A new session starts at the saved entry point, with no background timer.
  const resumed = await open(game, storage);
  assert.deepEqual(resumed.session.getStory(), afterBranch);
  assert.equal(resumed.clock.timers.size, 0);
  resumed.session.activate(chat);
  resumed.clock.tick(); // unlock_chat
  const route = resumed.session.getView().route;
  assert.equal(route.chat.id, "walk");
  assert.equal(route.waitingForChat, true);
  assert.deepEqual(resumed.session.getView().context, chat);
  assert.equal(resumed.clock.timers.size, 0);
  resumed.session.activate(walk);
  resumed.clock.tick(10);
  resumed.session.activate(chat);
  resumed.clock.tick(100);
  assert.equal(resumed.session.getStory().messages.length, 1);
  resumed.session.activate(walk);
  resumed.clock.tick(14);
  assert.equal(resumed.session.getStory().messages.length, 1);
  resumed.clock.tick(1);
  assert.equal(resumed.session.getStory().messages.at(-1).message_id, "park_photo");
  assert.deepEqual(resumed.session.getCollection().openedMediaIds, ["park"]);

  resumed.clock.tick(); // update_variables
  const [staleJoin] = resumed.clock.timers.keys();
  resumed.session.activate({ screen: "settings" });
  staleJoin();
  resumed.clock.tick();
  assert.equal(resumed.session.getStory().cursor.commandId, "join");
  resumed.session.activate(walk);
  resumed.clock.tick(); // goto_episode
  await resumed.session.flush();
  assert.equal(JSON.parse(storage.files.get("current")).story.cursor.episodeId, "next_morning");
  resumed.clock.tick(); // branch
  await resumed.session.flush();
  assert.equal(JSON.parse(storage.files.get("current")).story.cursor.episodeId, "ending_walk");

  const [staleEnd] = resumed.clock.timers.keys();
  await resumed.session.loadSlot("before-choice");
  staleEnd();
  assert.deepEqual(resumed.session.getStory().visitedEpisodeIds, ["start"]);
  assert.equal(resumed.session.getStory().cursor.commandId, "reply");
  assert.equal(resumed.clock.timers.size, 0);
  assert.deepEqual(resumed.session.getCollection().openedMediaIds, ["park"]);
  assert.deepEqual(resumed.session.getSettings(), { speed: 1, autoReplies: true, blur: false, showChoiceConsequences: false });
  resumed.session.activate(chat);
  assert.equal(resumed.session.selectChoice(resumed.session.getStory().cursor, "discuss"), true);
  resumed.clock.tick(); // branch
  resumed.clock.tick(); // advance_time
  resumed.clock.tick(30); // message
  resumed.clock.tick(); // goto_episode
  resumed.clock.tick(); // branch
  await resumed.session.flush();
  const beforeEnd = storage.writes.length;
  const [end] = resumed.clock.timers.keys();
  resumed.clock.tick();
  await resumed.session.flush();
  const final = resumed.session.getStory();
  assert.deepEqual(getStoryEnding(game, final), { episodeId: "ending_home", commandId: "ending" });
  assert.deepEqual(final.visitedEpisodeIds, ["start", "discussion", "next_morning", "ending_home"]);
  assert.deepEqual(final.messages.map(({ message_id }) => message_id), ["discuss_reply", "discuss_plan"]);
  assert.deepEqual(JSON.parse(storage.files.get("current")).story, final);
  assert.equal(storage.writes.length, beforeEnd + 1);
  end();
  resumed.clock.tick(1000);
  await resumed.session.flush();
  assert.equal(storage.writes.length, beforeEnd + 1);
  assert.equal(resumed.clock.timers.size, 0);

  const reopened = await open(game, storage);
  assert.deepEqual(reopened.session.getStory(), final);
  assert.deepEqual(reopened.session.getCollection().openedMediaIds, ["park"]);
  assert.equal(reopened.clock.timers.size, 0);
  assert.equal(storage.writes.length, beforeEnd + 1);
});

test("the bundled linear game reads v1 snapshots with or without variables and without a route", async () => {
  const directory = new URL("../game/", import.meta.url);
  const game = await loadValidatedGamePackage({ readText: (path) => readFile(new URL(path, directory), "utf8") });
  const initial = createInitialStoryState(game);
  const state = step(game, initial);
  for (const includeVariables of [true, false]) {
    const record = createCurrentSave(game, state, savedAt);
    const legacy = structuredClone(record);
    delete legacy.story.visitedEpisodeIds;
    if (!includeVariables) delete legacy.story.variables;
    assert.deepEqual(parseSave(game, "current", JSON.stringify(legacy)), record);
  }
});
