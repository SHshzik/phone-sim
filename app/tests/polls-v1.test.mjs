import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createCurrentSave, createSlotSave, parseSave, serializeSave } from "../src/save-data.ts";
import {
  createInitialStoryState, getNextStoryCommand, getPendingPoll, getPollResults,
  isValidStoryState, selectChoice, selectPollOption, stepStory,
} from "../src/story-execution.ts";

const root = new URL("./fixtures/game-v1-polls/", import.meta.url);

function load(edit = () => {}, members, editPark = () => {}) {
  return loadValidatedGamePackage({
    async readText(path) {
      const data = JSON.parse(await readFile(new URL(path, root), "utf8"));
      if (path === "plan.json") edit(data.commands[0], data.commands);
      if (path === "park.json") editPark(data.commands);
      if (members && path === "chats.json") data[0].member_ids = members;
      return JSON.stringify(data);
    },
  });
}

test("polls preserve deciding, majority and tie cases before a regular branch", async () => {
  const game = await load();
  const [place, drink, travel, branch] = game.chapters[0].episodes[0].commands;
  assert.deepEqual(place.npc_votes.map(v => v.option_id), ["park", "pier"]);
  assert.deepEqual(drink.npc_votes.map(v => v.option_id), ["tea", "tea"]);
  assert.deepEqual(travel.npc_votes.map(v => v.option_id), ["bus"]);
  assert.deepEqual(travel.tie_break_order, ["bike", "bus", "walk"]);
  assert.equal(branch.condition.variable_id, place.options[0].winner_effects[0].variable_id);
  await load(p => { p.sender_id = "player"; p.npc_votes = []; });
});

for (const [label, edit, code = "INVALID_STRUCTURE", members] of [
  ["blank question", p => { p.question = "  "; }],
  ["single option", p => p.options.pop()],
  ["blank option", p => { p.options[0].text = "\n"; }],
  ["blank hint", p => { p.options[0].consequence_hint = ""; }],
  ["delay", p => { p.delay_ms = 1; }],
  ["negative time", p => { p.advance_minutes = -1; }],
  ["anonymous mode", p => { p.anonymous = true; }],
  ["option goto", p => { p.options[0].goto = "park"; }],
  ["weighted vote", p => { p.npc_votes[0].weight = 2; }],
  ["missing votes", p => { delete p.npc_votes; }],
  ["missing order", p => { delete p.tie_break_order; }],
  ["duplicate priority", p => { p.tie_break_order[0] = "park"; }, "INVALID_TIE_BREAK_ORDER"],
  ["unknown priority", p => { p.tie_break_order[0] = "missing"; }, "INVALID_TIE_BREAK_ORDER"],
  ["partial order", p => p.options.push({ id: "home", text: "Домой" }), "INVALID_TIE_BREAK_ORDER"],
  ["command collision", p => { p.id = "drink"; }, "DUPLICATE_ID"],
  ["option collision", p => { p.options[0].id = "pier"; }, "DUPLICATE_ID"],
  ...["gate", "boat", "travel_vote"].map(id => [id, p => { p.message_id = id; }, "DUPLICATE_ID"]),
  ["unknown chat", p => { p.chat_id = "missing"; }, "UNKNOWN_CHAT"],
  ["private chat", undefined, "INVALID_POLL_CHAT", ["player", "mira"]],
  ["missing player", undefined, "INVALID_POLL_CHAT", ["ira", "mira", "lev"]],
  ["outside organizer", p => { p.sender_id = "ira"; }, "SENDER_NOT_CHAT_MEMBER"],
  ["unknown organizer", p => { p.sender_id = "missing"; }, "UNKNOWN_CHARACTER"],
  ["outside voter", p => { p.npc_votes[0].character_id = "ira"; }, "INVALID_POLL_VOTER"],
  ["player vote", p => { p.npc_votes[0].character_id = "player"; }, "INVALID_POLL_VOTER"],
  ["duplicate voter", p => { p.npc_votes[0].character_id = "lev"; }, "DUPLICATE_ID"],
  ["unknown option", p => { p.npc_votes[0].option_id = "home"; }, "UNKNOWN_POLL_OPTION"],
  ["unknown variable", p => { p.options[0].vote_effects[0].variable_id = "missing"; }, "UNKNOWN_VARIABLE"],
  ["wrong type", p => { p.options[0].winner_effects[0].value = 1; }, "INVALID_VARIABLE_EFFECT"],
  ["add to boolean", p => { Object.assign(p.options[0].vote_effects[0], { op: "add", value: 1 }); }, "INVALID_VARIABLE_EFFECT"],
]) {
  test("poll rejects " + label, async () => {
    await assert.rejects(load(edit, members), error =>
      error.code === code || !!error.errors?.some(e => e.code === code));
  });
}

test("poll waits for an explicit vote, leaves the current save readable and rejects a skipped poll", async () => {
  const game = await load();
  const state = createInitialStoryState(game);
  const snapshot = createCurrentSave(game, state, "2026-12-29T10:00:00Z");
  const read = () => parseSave(game, "current", JSON.stringify(snapshot)).story;
  const rejected = { status: "rejected", reason: "POLL_REQUIRED", state };
  assert.deepEqual(stepStory(game, state, state.cursor), rejected);
  assert.deepEqual(selectChoice(game, state, state.cursor, "park"), { ...rejected, reason: "NO_PENDING_CHOICE" });
  const playback = createPhonePlayback(game, {
    media: await prepareGameMedia(game, { find: assert.fail }), now: () => 0,
    readStory: () => state, schedule: assert.fail, commitStory: assert.fail,
  });
  playback.update({ screen: "messenger" }, 1, true);
  playback.update({ screen: "chat", chatId: "group" }, 2, true);
  assert.equal(playback.getView().route.waitingForChat, false);
  assert.equal(playback.getView().poll.message_id, "place_vote");
  assert.equal(playback.getView().choice, undefined);
  assert.equal(playback.send(state.cursor), false);
  assert.equal(playback.accelerate(state.cursor), false);
  assert.equal(playback.selectChoice(state.cursor, "park"), false);
  assert.deepEqual(read(), state);
  snapshot.story.cursor = { episodeId: "plan", commandId: "drink" };
  assert.throws(read, { code: "INCOMPATIBLE_STORY" });
});

const savedAt = "2026-12-29T10:00:00Z";
function saves(game, state) {
  return [createCurrentSave(game, state, savedAt), createSlotSave(game, "manual", state, savedAt)];
}

function roundTrip(game, state) {
  assert.equal(isValidStoryState(game, state), true);
  for (const save of saves(game, state)) {
    const restored = parseSave(game, save.kind, serializeSave(game, save)).story;
    assert.deepEqual(restored, state);
    assert.deepEqual(getPollResults(game, restored), getPollResults(game, state));
  }
  return state;
}

function applied(game, result) {
  assert.equal(result.status, "applied", result.reason);
  return roundTrip(game, result.state);
}

function vote(game, state, option) {
  const poll = getPendingPoll(game, state);
  return applied(game, selectPollOption(game, state, poll.cursor, poll.chat_id, poll.message_id, option));
}

function step(game, state) {
  return applied(game, stepStory(game, state, state.cursor));
}

test("pending poll exposes only the current question, organizer, options and hints", async () => {
  const game = await load();
  const state = createInitialStoryState(game);
  const view = {
    type: "poll", id: "place", chat_id: "group", sender_id: "mira", message_id: "place_vote",
    question: "Куда пойдём?",
    options: [
      { id: "park", text: "В парк", consequence_hint: "Мира запомнит, что тебе нравится парк." },
      { id: "pier", text: "На причал" },
    ],
  };
  assert.deepEqual(getNextStoryCommand(game, state), view);
  assert.deepEqual(getPendingPoll(game, state), { ...view, cursor: state.cursor });
  assert.deepEqual(getPollResults(game, state), []);
  const legacy = createCurrentSave(game, state, savedAt);
  delete legacy.story.variables;
  delete legacy.story.visitedEpisodeIds;
  assert.deepEqual(parseSave(game, "current", JSON.stringify(legacy)).story, state);
});

for (const place of ["park", "pier"]) {
  test("poll route and both codecs through " + place, async () => {
    const game = await load();
    const start = roundTrip(game, createInitialStoryState(game));
    const first = vote(game, start, place);
    assert.equal(first.cursor.commandId, "drink");
    assert.equal(first.storyMinutes, start.storyMinutes + 2);
    assert.deepEqual(first.variables, { my_park: place === "park", park_won: place === "park", score: 0 });
    assert.deepEqual(first.messages, [{
      message_id: "place_vote", chat_id: "group", sender_id: "mira",
      pollOptionId: place, sentAtMinutes: first.storyMinutes,
    }]);
    const [result] = getPollResults(game, first);
    assert.equal(result.winnerId, place);
    assert.deepEqual(result.counts, place === "park" ? { park: 2, pier: 1 } : { park: 1, pier: 2 });
    assert.equal(getPollResults(game, first).length, 1);
    const drink = place === "park" ? "tea" : "coffee";
    const second = vote(game, first, drink);
    assert.equal(second.variables.score, drink === "tea" ? 4 : 11);
    const majority = getPollResults(game, second)[1];
    assert.equal(majority.winnerId, "tea");
    assert.equal(majority.pollOptionId, drink);
    assert.deepEqual(majority.counts, drink === "tea" ? { tea: 3, coffee: 0 } : { tea: 2, coffee: 1 });
    const third = vote(game, second, "walk");
    const tie = getPollResults(game, third)[2];
    assert.deepEqual(tie.counts, { walk: 1, bus: 1, bike: 0 });
    assert.equal(tie.winnerId, "bus");
    assert.equal(third.variables.score, second.variables.score + 7);
    assert.equal(getPendingPoll(game, third), undefined);
    const entered = step(game, third);
    assert.deepEqual(entered.visitedEpisodeIds, ["plan", place]);
    const reply = place === "park" ? step(game, entered)
      : applied(game, selectChoice(game, entered, entered.cursor, "here"));
    const end = step(game, reply);
    assert.equal(end.status, "story-completed");
    assert.deepEqual(end.messages.map(m => m.sentAtMinutes), Array(4).fill(first.storyMinutes));
    assert.deepEqual(getPollResults(game, end).map(p => p.messageIndex), [0, 1, 2]);
    assert.deepEqual(selectPollOption(game, end, start.cursor, "group", "place_vote", place),
      { status: "rejected", reason: "STORY_COMPLETED", state: end });
  });
}

test("same-minute text, vote and choice preserve history order, absent voters abstain", async () => {
  const game = await load((p, commands) => {
    p.npc_votes = [];
    delete p.advance_minutes;
    commands.unshift({ type: "message", id: "hi", message_id: "hi", sender_id: "lev", chat_id: "group", text: "Привет" });
    commands.splice(2, 0, { type: "choice", id: "ok", chat_id: "group",
      options: [{ id: "ok", message_id: "ok", text: "Да" }] });
  });
  const first = step(game, createInitialStoryState(game));
  const voted = vote(game, first, "pier");
  const reply = applied(game, selectChoice(game, voted, voted.cursor, "ok"));
  const [result] = getPollResults(game, reply);
  assert.deepEqual(result.counts, { park: 0, pier: 1 });
  assert.equal(result.messageIndex, 1);
  assert.equal(result.sentAtMinutes, first.storyMinutes);
  assert.deepEqual(reply.messages.map(m => m.message_id), ["hi", "place_vote", "ok"]);
  assert.equal(selectPollOption(game, voted, voted.cursor, "group", "place_vote", "pier").reason, "NO_PENDING_POLL");
});

test("rejects stale, repeated, misaddressed and locked votes", async () => {
  const game = await load();
  const state = createInitialStoryState(game);
  const next = vote(game, state, "park");
  for (const [current, chat, id, option, reason] of [
    [next, "group", "place_vote", "park", "STALE_CURSOR"],
    [state, "other", "place_vote", "park", "NO_PENDING_POLL"],
    [state, "group", "drink_vote", "park", "NO_PENDING_POLL"],
    [state, "group", "place_vote", "tea", "UNKNOWN_OPTION"],
  ]) {
    assert.deepEqual(selectPollOption(game, current, state.cursor, chat, id, option),
      { status: "rejected", reason, state: current });
  }
  game.manifest.initial_chat_ids = [];
  const locked = createInitialStoryState(game);
  assert.equal(getPendingPoll(game, locked), undefined);
  assert.equal(stepStory(game, locked, locked.cursor).reason, "CHAT_LOCKED");
  assert.deepEqual(selectPollOption(game, locked, locked.cursor, "group", "place_vote", "park"),
    { status: "rejected", reason: "CHAT_LOCKED", state: locked });
});

test("runtime rechecks poll membership, votes, order and effects without partial writes", async () => {
  for (const [edit, reason = "INVALID_POLL"] of [
    [p => { p.sender_id = "ira"; }],
    [p => { p.npc_votes[0].character_id = "player"; }],
    [p => { p.npc_votes[0].character_id = "lev"; }],
    [p => { p.npc_votes[0].character_id = "ira"; }],
    [p => { p.npc_votes[0].option_id = "missing"; }],
    [p => { p.tie_break_order = ["park", "park"]; }],
    [p => { p.options[1].id = "park"; }],
    [(_, game) => { game.chats[0].member_ids = ["mira", "lev", "ira"]; }],
    [p => { p.advance_minutes = Number.MAX_SAFE_INTEGER; }, "TIME_OVERFLOW"],
    [p => { p.options[0].winner_effects[0].value = 1; }, "INVALID_VARIABLE_EFFECT"],
    [p => {
      p.options[0].vote_effects.push({ op: "set", variable_id: "score", value: Number.MAX_SAFE_INTEGER });
      p.options[0].winner_effects.push({ op: "add", variable_id: "score", value: 1 });
    }, "VARIABLE_OVERFLOW"],
  ]) {
    const game = await load();
    const state = createInitialStoryState(game);
    const before = structuredClone(state);
    edit(game.chapters[0].episodes[0].commands[0], game);
    const result = selectPollOption(game, state, state.cursor, "group", "place_vote", "park");
    assert.deepEqual(result, { status: "rejected", reason, state: before });
    assert.equal(result.state, state);
  }
});

test("replay rejects missing, extra, forged or misplaced votes and inconsistent routes", async () => {
  const game = await load();
  const first = vote(game, createInitialStoryState(game), "park");
  const third = vote(game, vote(game, first, "coffee"), "walk");
  const entered = step(game, third);
  for (const save of saves(game, entered)) {
    for (const edit of [
      s => { s.messages.shift(); },
      s => { s.messages.push(s.messages[0]); },
      s => { s.messages.reverse(); },
      s => { delete s.messages[0].pollOptionId; },
      s => { s.messages[0].pollOptionId = "pier"; },
      s => { s.messages[2].pollOptionId = "park"; },
      s => { s.messages[1].winnerId = "coffee"; },
      s => { s.messages[1].counts = { coffee: 3 }; },
      s => { s.messages[0].sender_id = "lev"; },
      s => { s.messages[0].chat_id = "other"; },
      s => { s.messages[1].message_id = "place_vote"; },
      s => { s.messages[0].sentAtMinutes++; },
      s => { s.variables.score++; },
      s => { s.cursor.commandId = "finish"; },
      s => { s.visitedEpisodeIds[1] = s.cursor.episodeId = "pier"; },
    ]) {
      const bad = structuredClone(save);
      edit(bad.story);
      assert.equal(isValidStoryState(game, bad.story), false, String(edit));
      assert.deepEqual(getPollResults(game, bad.story), []);
      assert.throws(() => parseSave(game, bad.kind, JSON.stringify(bad)), { code: "INCOMPATIBLE_STORY" });
    }
  }
});

test("a poll from a skipped branch cannot appear in the other ending", async () => {
  const base = await load();
  const extra = { ...base.chapters[0].episodes[0].commands[0], message_id: "park_only", advance_minutes: 0 };
  const game = await load(undefined, undefined, commands => commands.splice(1, 0, extra));
  const start = createInitialStoryState(game);
  function enter(place) {
    return step(game, vote(game, vote(game, vote(game, start, place), "tea"), "bus"));
  }
  const park = vote(game, step(game, enter("park")), "pier");
  const pier = enter("pier");
  const end = step(game, applied(game, selectChoice(game, pier, pier.cursor, "here")));
  assert.equal(getPollResults(game, park).length, 4);
  assert.equal(getPollResults(game, end).length, 3);
  assert.equal(getPendingPoll(game, end), undefined);
  for (const save of saves(game, end)) {
    save.story.messages = [...end.messages, park.messages.at(-1)];
    assert.throws(() => parseSave(game, save.kind, JSON.stringify(save)), { code: "INCOMPATIBLE_STORY" });
  }
});
