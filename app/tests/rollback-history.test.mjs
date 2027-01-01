import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createRollbackHistory, ROLLBACK_STEP_LIMIT } from "../src/rollback-history.ts";
import { createCurrentSave, createProfileSave, createSlotSave, restoreSavedSession } from "../src/save-data.ts";
import { mergeStoryMediaReceipts } from "../src/media-collection.ts";
import {
  advanceEpisode, confirmSocialPostView, continueSocialCommentStory, createInitialStoryState, getPendingChoice,
  getStoryControlChatId, isValidStoryState, selectChoice, selectPollOption, setSocialPostLiked, stepStory,
  submitSocialComment, subscribeToSocialProfile,
} from "../src/story-execution.ts";

function load(name, edit = () => {}) {
  const root = new URL(`./fixtures/game-v1-${name}/`, import.meta.url);
  return loadValidatedGamePackage({ async readText(path) {
    const data = JSON.parse(await readFile(new URL(path, root), "utf8"));
    edit(path, data);
    return JSON.stringify(data);
  } });
}
const message = (id, fields = {}) => ({
  id, type: "message", message_id: id, chat_id: "planning", sender_id: "mira", text: id, ...fields,
});
const single = id => ({ id, type: "choice", chat_id: "planning", options: [{ id: "yes", message_id: `${id}_reply`, text: id }] });
const savedAt = "2027-01-01T00:00:00Z";

function frozen(value) {
  if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
}
function run(game, limit) {
  const initial = frozen(createInitialStoryState(game));
  const history = createRollbackHistory(game, initial, limit);
  const state = () => history.capture().state;
  function record(operation, expected = "recorded") {
    const ticket = history.capture();
    const result = operation(ticket.state);
    assert.equal(result.status, "applied");
    frozen(result.state);
    assert.equal(history.record(ticket, result), expected);
    assert.strictEqual(history.capture().state, result.state);
    assert.equal(isValidStoryState(game, result.state), true);
    return ticket.state;
  }
  return { initial, state, history, record,
    step(expected) { return record(s => stepStory(game, s, s.cursor), expected); },
    choice(id, expected) { return record(s => selectChoice(game, s, s.cursor, id), expected); },
  };
}

test("records each delivered message and single reply, not skipped conditions, time or calculations", async () => {
  const game = await load("transfers", (path, data) => {
    if (path === "start.json") data.commands.unshift(
      message("intro"), single("one"), single("two"),
      message("conditional", { condition: { variable_id: "agreed", op: "eq", value: true } }),
      { id: "time", type: "advance_time", minutes: 9 },
      { id: "effect", type: "update_variables", effects: [{ variable_id: "trust", op: "set", value: 1 }] },
    );
  });
  const r = run(game);
  assert.equal(r.history.previousStep(), undefined);
  assert.equal(r.history.previousChoice(), undefined);
  assert.equal(r.history.rewindStep(), undefined);
  assert.strictEqual(r.history.capture().state, r.initial);
  r.step();
  const beforeOne = r.choice("yes");
  const beforeTwo = r.choice("yes");
  assert.strictEqual(r.history.previousStep().state, beforeTwo);
  assert.equal(r.history.previousStep().isChoice, false);
  assert.equal(r.history.previousChoice(), undefined);
  assert.equal(r.history.size, 3);
  r.step("advanced"); r.step("advanced"); r.step("advanced");
  assert.equal(r.history.size, 3);
  assert.equal(r.state().storyMinutes, r.initial.storyMinutes + 9);
  assert.equal(r.state().variables.trust, 1);
  assert.equal(getPendingChoice(game, r.state()).options.length, 2);
  assert.equal(r.history.previousChoice(), undefined); // merely offered is not chosen

  const beforeChoice = r.choice("agree");
  assert.strictEqual(r.history.previousChoice().state, beforeChoice);
  assert.deepEqual(beforeChoice.variables, { trust: 1, agreed: false, place: "Парк" });
  assert.equal(r.state().variables.trust, 3);
  assert.strictEqual(r.history.rewindChoice().state, beforeChoice);
  assert.strictEqual(r.history.rewindStep().state, beforeTwo);
  assert.strictEqual(r.history.rewindStep().state, beforeOne);
  assert.strictEqual(r.history.rewindStep().state, r.initial);
  assert.equal(r.history.rewindStep(), undefined);
  assert.equal(r.initial.messages.length, 0);
});

test("restores branch, all chats, media, clock and effects; a new answer leaves the old future behind", async () => {
  const game = await load("transfers");
  const r = run(game);
  r.choice("agree"); r.step("advanced"); // branch into agreement, no own checkpoint
  const beforeUnlock = r.step();
  const beforePhoto = r.step();
  assert.equal(getStoryControlChatId(game, r.state()), "walk");
  assert.deepEqual(r.state().messages.map(m => m.media_id), [undefined, "park"]);
  const oldFuture = r.state();
  assert.equal(oldFuture.storyMinutes, beforePhoto.storyMinutes + 4);
  assert.deepEqual(oldFuture.availableChatIds, ["planning", "walk"]);
  assert.equal(r.history.previousStep().kind, "message");
  assert.strictEqual(r.history.rewindStep().state, beforePhoto);
  assert.equal(r.state().messages.length, 1);
  assert.strictEqual(r.history.previousStep().state, beforeUnlock);
  assert.strictEqual(r.history.rewindChoice().state, r.initial);
  assert.equal(r.history.previousStep(), undefined);
  r.choice("discuss"); r.step("advanced"); r.step("advanced"); r.step();
  assert.equal(r.state().cursor.episodeId, "discussion");
  assert.deepEqual(r.state().availableChatIds, ["planning"]);
  assert.deepEqual(r.state().messages.map(m => m.message_id), ["discuss_reply", "discuss_plan"]);
  assert.deepEqual(r.state().variables, r.initial.variables);
  assert.equal(oldFuture.messages[1].media_id, "park");
  assert.equal(createCurrentSave(game, r.state(), savedAt).story.cursor.episodeId, "discussion");
});

test("a real vote is a choice checkpoint with both vote and winner effects", async () => {
  const game = await load("polls");
  const r = run(game);
  const rejected = selectPollOption(game, r.state(), r.state().cursor, "group", "place_vote", "missing");
  assert.equal(r.history.record(r.history.capture(), rejected), "ignored");
  assert.equal(r.history.previousChoice(), undefined);
  r.record(s => selectPollOption(game, s, s.cursor, "group", "place_vote", "park"));
  assert.equal(r.history.previousChoice().kind, "poll");
  assert.equal(r.state().variables.my_park, true);
  assert.equal(r.state().variables.park_won, true);
  assert.strictEqual(r.history.rewindChoice().state, r.initial);
  r.record(s => selectPollOption(game, s, s.cursor, "group", "place_vote", "pier"));
  assert.equal(r.state().variables.my_park, false);
  assert.equal(r.state().variables.park_won, false);
});

test("keeps fifty steps and the latest evicted multi-option choice; older choices are discarded", async () => {
  const game = await load("transfers", (path, data) => {
    if (path === "start.json") {
      const [choice, branch] = data.commands;
      const earlier = { ...structuredClone(choice), id: "earlier", options: choice.options.map(o => ({ ...o, message_id: `early_${o.message_id}` })) };
      data.commands = [earlier, choice, ...Array.from({ length: 55 }, (_, i) => message(`msg_${i}`)), branch];
    }
  });
  const r = run(game);
  r.choice("discuss");
  const target = r.choice("agree");
  for (let i = 0; i < 55; i++) r.step();
  assert.equal(r.history.size, ROLLBACK_STEP_LIMIT);
  assert.strictEqual(r.history.previousChoice().state, target);
  for (let i = 0; i < ROLLBACK_STEP_LIMIT; i++) assert.ok(r.history.rewindStep());
  assert.equal(r.history.rewindStep(), undefined);
  assert.strictEqual(r.history.previousChoice().state, target);
  assert.strictEqual(r.history.rewindChoice().state, target);
  assert.equal(r.history.size, 0);
  assert.equal(r.history.previousChoice(), undefined);
  assert.equal(r.history.rewindChoice(), undefined);
  assert.deepEqual(r.state().messages.map(m => m.message_id), ["early_discuss_reply"]);
});

test("rewinding a choice in the recent buffer preserves the evicted earlier choice", async () => {
  const game = await load("transfers", (path, data) => {
    if (path === "start.json") {
      const [choice, branch] = data.commands;
      data.commands = [choice, message("m1"), message("m2"),
        { ...choice, id: "second", options: choice.options.map(o => ({ ...o, message_id: `second_${o.message_id}` })) }, branch];
    }
  });
  const r = run(game, 2);
  r.choice("discuss"); r.step(); r.step();
  const second = r.choice("agree");
  assert.strictEqual(r.history.rewindChoice().state, second);
  assert.strictEqual(r.history.rewindChoice().state, r.initial);
  assert.equal(r.history.previousChoice(), undefined);
});

test("rejects stale/duplicate callbacks including after rewinding to the very same state object and reset", async () => {
  const game = await load("transfers");
  const r = run(game);
  const t = r.history.capture();
  const rejected = stepStory(game, t.state, t.state.cursor);
  assert.equal(rejected.status, "rejected");
  assert.equal(r.history.record(t, rejected), "ignored");
  const applied = selectChoice(game, t.state, t.state.cursor, "agree");
  assert.equal(r.history.record(t, applied), "recorded");
  assert.equal(r.history.record(t, applied), "ignored");
  assert.strictEqual(r.history.rewindStep().state, t.state);
  assert.notStrictEqual(r.history.capture(), t);
  assert.equal(r.history.record(t, applied), "ignored");
  r.choice("discuss");
  const beforeReset = r.history.capture();
  const staleBranch = stepStory(game, beforeReset.state, beforeReset.state.cursor);
  r.history.reset(r.initial);
  assert.equal(r.history.record(beforeReset, staleBranch), "ignored");
  assert.equal(r.history.size, 0);
  assert.equal(r.history.previousChoice(), undefined);
  assert.throws(() => r.history.reset({ ...r.initial, gameId: "another" }));
  assert.strictEqual(r.state(), r.initial);
  assert.throws(() => createRollbackHistory(game, r.initial, 0), RangeError);
  assert.throws(() => createRollbackHistory(game, r.initial, 51), RangeError);
});

test("records changes to visible social facts, not repeats or time; restores local comment story choices", async () => {
  const game = await load("social");
  const r = run(game);
  r.step(); r.step(); r.step("advanced"); r.step();
  r.step("advanced"); r.step("advanced"); // duplicate publication and unlock
  r.record(s => subscribeToSocialProfile(game, s, "lantern", "lantern_editor"));
  r.record(s => confirmSocialPostView(game, s, "lantern", "notice"));
  r.record(s => setSocialPostLiked(game, s, "lantern", "notice", true));
  const beforeComment = r.record(s => submitSocialComment(game, s, "lantern", "notice", "see_you"));
  assert.strictEqual(r.history.previousChoice().state, beforeComment);
  const beforeNode = r.record(s => continueSocialCommentStory(game, s, "lantern", "notice", "meeting", "park"));
  assert.strictEqual(r.history.previousChoice().state, beforeNode);
  r.record(s => continueSocialCommentStory(game, s, "lantern", "notice", "park_route", "park"));
  assert.equal(r.history.previousStep().isChoice, false);
  assert.strictEqual(r.history.rewindChoice().state, beforeNode);
  assert.equal(r.state().social.commentStories[0].choices.length, 0);
  r.record(s => continueSocialCommentStory(game, s, "lantern", "notice", "meeting", "bridge"));
  assert.equal(r.state().social.commentStories[0].choices[0].optionId, "bridge");
  assert.strictEqual(r.history.rewindChoice().state, beforeNode);
  assert.strictEqual(r.history.rewindChoice().state, beforeComment);
  assert.equal(r.state().social.submittedComments.length, 0);
  assert.deepEqual(r.state().social.likedPostIds, ["notice"]);
  assert.deepEqual(r.state().social.viewedPostIds, ["notice"]);
  assert.ok(r.state().social.publications.some(p => p.postId === "plans"));
  assert.equal(r.state().messages[0].media_id, "park");
});

test("history keeps only story state, and save restoration preserves the global profile and hand slot", async () => {
  const game = await load("social");
  const r = run(game);
  const slot = createSlotSave(game, "slot-before", r.initial, savedAt);
  const slotData = JSON.stringify(slot);
  r.step(); r.step(); // delivered park attachment
  const initialProfile = createProfileSave(game);
  const collection = mergeStoryMediaReceipts(game, r.state(), initialProfile.collection, new Set(["park", "bridge", "fountain"]));
  const profile = frozen(createProfileSave(game, collection, { ...initialProfile.settings, speed: 2, blur: false }, ["hello_mira"]));
  const profileData = JSON.stringify(profile);
  const point = r.history.rewindStep();
  assert.equal(point.state.messages.length, 0);
  assert.deepEqual(Object.keys(point).sort(), ["isChoice", "kind", "state"]);
  const restored = restoreSavedSession(game, profile, createCurrentSave(game, point.state, savedAt));
  assert.deepEqual(restored.profile.collection.openedMediaIds, ["park"]);
  assert.deepEqual(restored.profile.readMessageIds, ["hello_mira"]);
  assert.equal(restored.profile.settings.speed, 2);
  assert.equal(restored.profile.settings.blur, false);
  assert.equal(JSON.stringify(profile), profileData);
  assert.equal(JSON.stringify(slot), slotData);
  r.history.reset(slot.story);
  assert.equal(r.history.size, 0);
  assert.equal(r.history.previousChoice(), undefined);
});

test("repeated reaction is not a step; real reactions and deleted message can be restored", async () => {
  const game = await load("transfers", (path, data) => {
    if (path === "start.json") {
      const reaction = { type: "set_message_reaction", chat_id: "planning", sender_id: "mira", target_message_id: "intro", emoji: "👍" };
      data.commands.unshift(message("intro"), { id: "react", ...reaction }, { id: "repeat", ...reaction },
        { id: "delete", type: "delete_message", chat_id: "planning", sender_id: "mira", target_message_id: "intro", reveal_to_player: true });
    }
  });
  const r = run(game);
  r.step(); const beforeReaction = r.step(); r.step("advanced"); const beforeDeletion = r.step();
  assert.equal(r.history.size, 3);
  assert.equal(r.state().messageEvents.deletions.length, 1);
  assert.strictEqual(r.history.rewindStep().state, beforeDeletion);
  assert.equal(r.state().messageEvents.deletions.length, 0);
  assert.equal(r.state().messageEvents.reactions.length, 1);
  assert.strictEqual(r.history.rewindStep().state, beforeReaction);
  assert.equal(r.state().messageEvents.reactions.length, 0);
});

test("ordinary episode advancement and story completion do not create extra steps", async () => {
  const game = await load("transfers", (path, data) => {
    if (path === "game.json") data.chapters = [{ id: "only", episodes: [data.chapters[0].episodes[0]] }];
    if (path === "start.json") data.commands = [message("last")];
  });
  const r = run(game);
  r.step();
  assert.equal(r.state().status, "episode-completed");
  r.record(s => advanceEpisode(game, s, s.cursor.episodeId), "advanced");
  assert.equal(r.state().status, "story-completed");
  assert.equal(r.history.size, 1);
  assert.strictEqual(r.history.rewindStep().state, r.initial);
});

test("unsatisfied wait produces no point and its satisfied continuation is only a technical tick", async () => {
  const game = await load("social", (path, data) => {
    if (path === "episode.json") data.commands = [
      { id: "wait", type: "wait_for_action", chat_id: "park_chat", action: { type: "subscribe_social_profile", app_id: "courtyard", profile_id: "mira_courtyard" } },
    ];
  });
  const r = run(game);
  const before = r.history.capture();
  const waiting = stepStory(game, before.state, before.state.cursor);
  assert.equal(waiting.status, "waiting");
  assert.equal(r.history.record(before, waiting), "ignored");
  assert.strictEqual(r.history.capture(), before);
  assert.equal(r.history.size, 0);
  r.record(s => subscribeToSocialProfile(game, s, "courtyard", "mira_courtyard"));
  r.step("advanced");
  assert.equal(r.history.size, 1);
  assert.strictEqual(r.history.rewindStep().state, r.initial);
  assert.equal(stepStory(game, r.state(), r.state().cursor).status, "waiting");
});

test("an actually delivered condition is visible and a hidden tick before it is preserved in the checkpoint", async () => {
  const game = await load("transfers", (path, data) => {
    if (path === "start.json") data.commands.splice(1, 0,
      { id: "advance", type: "advance_time", minutes: 12 },
      message("conditional", { condition: { variable_id: "agreed", op: "eq", value: true }, media_id: "park" }),
    );
  });
  const r = run(game);
  r.choice("agree"); r.step("advanced"); const before = r.step();
  assert.equal(r.state().messages[1].media_id, "park");
  assert.strictEqual(r.history.rewindStep().state, before);
  assert.equal(r.state().storyMinutes, r.initial.storyMinutes + 12);
  assert.equal(r.state().variables.agreed, true);
  assert.equal(r.state().messages.length, 1);
});
