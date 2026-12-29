import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createCurrentSave, parseSave } from "../src/save-data.ts";
import { createInitialStoryState, selectChoice, stepStory } from "../src/story-execution.ts";

const root = new URL("./fixtures/game-v1-polls/", import.meta.url);

function load(edit = () => {}, members) {
  return loadValidatedGamePackage({
    async readText(path) {
      const data = JSON.parse(await readFile(new URL(path, root), "utf8"));
      if (path === "plan.json") edit(data.commands[0]);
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

test("poll blocks playback, leaves the current save readable and rejects a skipped poll", async () => {
  const game = await load();
  const state = createInitialStoryState(game);
  const snapshot = createCurrentSave(game, state, "2026-12-29T10:00:00Z");
  const read = () => parseSave(game, "current", JSON.stringify(snapshot)).story;
  const rejected = { status: "rejected", reason: "POLL_UNSUPPORTED", state };
  assert.deepEqual(stepStory(game, state, state.cursor), rejected);
  assert.deepEqual(selectChoice(game, state, state.cursor, "park"), rejected);
  const playback = createPhonePlayback(game, {
    media: await prepareGameMedia(game, { find: assert.fail }), now: () => 0,
    readStory: () => state, schedule: assert.fail, commitStory: assert.fail,
  });
  playback.update({ screen: "messenger" }, 1, true);
  playback.update({ screen: "chat", chatId: "group" }, 2, true);
  assert.deepEqual(playback.getView().route, { status: "blocked", reason: "POLL_UNSUPPORTED" });
  assert.equal(playback.getView().choice, undefined);
  assert.equal(playback.send(state.cursor), false);
  assert.equal(playback.accelerate(state.cursor), false);
  assert.equal(playback.selectChoice(state.cursor, "park"), false);
  assert.deepEqual(read(), state);
  snapshot.story.cursor = { episodeId: "plan", commandId: "drink" };
  assert.throws(read, { code: "INCOMPATIBLE_STORY" });
});
