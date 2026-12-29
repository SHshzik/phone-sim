import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createCurrentSave, createProfileSave, createSlotSave, parseSave, restoreSavedSession, serializeSave } from "../src/save-data.ts";
import {
  advanceEpisode, createInitialStoryState, getDeletedMessageOriginal, getMessageView,
  selectChoice, selectPollOption, stepStory,
} from "../src/story-execution.ts";

const root = new URL("./fixtures/game-v1-message-events/", import.meta.url);

function load(edit = () => {}) {
  return loadValidatedGamePackage({
    async readText(path) {
      const data = JSON.parse(await readFile(new URL(path, root), "utf8"));
      if (path === "plan.json") edit(data.commands);
      return JSON.stringify(data);
    },
  });
}

test("message events accept choice and cross-episode targets even on optional routes", async () => {
  const game = await load();
  const [plan, park, finish] = game.chapters[0].episodes;
  assert.equal(plan.commands[2].reveal_to_player, undefined);
  assert.equal(finish.commands[0].reveal_to_player, true);
  assert.equal(finish.commands[0].target_message_id, park.commands.at(-1).message_id);
  assert.equal(park.commands[0].target_message_id, plan.commands[3].options[0].message_id);
  for (const emoji of ["👩🏽‍💻", "🇦🇲", "1️⃣", "❤", "❤️‍🔥"]) {
    await load(commands => { commands[1].emoji = emoji; });
  }
});

for (const [index, field, value, code = "INVALID_STRUCTURE", pointer = field] of [
  [1, "emoji", undefined], [1, "emoji", ""], [1, "emoji", " "], [1, "emoji", "<b>"],
  [1, "emoji", "👍❤️"], [1, "emoji", "👍<b>"],
  [1, "emoji", "1"], [1, "emoji", "🙂‍🙂", "INVALID_REACTION"],
  [2, "reveal_to_player", 1], [1, "reveal_to_player", false], [2, "emoji", "🔥"],
  [1, "effects", []], [2, "message_id", "new"], [2, "delay_ms", -1],
  [1, "delay_ms", 0.1], [2, "advance_minutes", 2 ** 53], [1, "advance_minutes", -1],
  [1, "target_message_id", "ask", "UNKNOWN_MESSAGE"],
  [1, "target_message_id", "going", "INVALID_MESSAGE_TARGET"],
  [2, "target_message_id", "view", "INVALID_MESSAGE_SENDER", "sender_id"],
  [1, "chat_id", "missing", "UNKNOWN_CHAT"], [1, "chat_id", "private", "INVALID_MESSAGE_TARGET", "target_message_id"],
  [1, "sender_id", "ira", "SENDER_NOT_CHAT_MEMBER"], [2, "sender_id", "lev", "INVALID_MESSAGE_SENDER"],
  [2, "sender_id", "missing", "UNKNOWN_CHARACTER"],
  ...[1, 2].map(i => [i, "sender_id", "player", "INVALID_MESSAGE_SENDER"]),
]) {
  test(`event ${index} rejects ${field} = ${JSON.stringify(value)}`, async () => {
    await assert.rejects(load(commands => { commands[index][field] = value; }), error =>
      (error.errors ?? [error]).some(e => e.code === code && e.file === "plan.json" &&
        e.fieldPath === `/commands/${index}/${pointer}`));
  });
}

test("polls cannot receive events, choice replies cannot be deleted", async () => {
  const poll = JSON.parse(await readFile(new URL("../game-v1-polls/plan.json", root), "utf8")).commands[2];
  poll.options.forEach(option => { delete option.vote_effects; delete option.winner_effects; });
  await assert.rejects(load(commands => {
    commands[0] = { ...poll, message_id: "question" };
  }), error => [1, 2].every(i => error.errors.some(e => e.code === "INVALID_MESSAGE_TARGET" &&
    e.fieldPath === `/commands/${i}/target_message_id`)));
  await assert.rejects(load(commands => {
    commands[2].target_message_id = "going";
    commands.splice(2, 0, ...commands.splice(3, 1));
  }), error => error.errors.some(e => e.code === "INVALID_MESSAGE_TARGET" &&
    e.fieldPath === "/commands/3/target_message_id"));
});

async function playback(game, state, options = {}) {
  const media = await prepareGameMedia(game, {
    find(path) {
      const url = new URL("../game-v1-media/" + path, root);
      return { url: url.href, readBytes: () => readFile(url) };
    },
  });
  return createPhonePlayback(game, {
    readStory: () => state, commitStory: assert.fail, schedule: assert.fail, now: () => 0, media, ...options,
  });
}

for (const type of ["delete_message", "set_message_reaction"]) {
  test(type + " waits in the target chat and rejects legacy saves beyond the event", async () => {
    const game = await load(commands => {
      if (type === "delete_message") commands.splice(1, 1);
    });
    const initial = createInitialStoryState(game);
    const state = stepStory(game, initial, initial.cursor).state;
    const before = structuredClone(state);
    const snapshot = createCurrentSave(game, state, "2026-12-29T10:00:00Z");
    const read = () => parseSave(game, "current", JSON.stringify(snapshot)).story;
    delete snapshot.story.messageEvents;
    const phone = await playback(game, state, { schedule: () => () => {} });
    for (const screen of ["messenger", "chat", "home", "chat"]) {
      phone.update(screen === "chat" ? { screen, chatId: "group" } : { screen }, 2, true);
      const view = phone.getView();
      assert.equal(view.route.chat.id, "group");
      assert.equal(view.route.waitingForChat, screen !== "chat");
      assert.equal(view.choice, undefined);
      assert.equal(view.poll, undefined);
      assert.equal(JSON.stringify(view).includes("В парк?"), false);
      assert.equal(phone.send(state.cursor), false);
      if (screen !== "chat") assert.equal(phone.accelerate(state.cursor), false);
      assert.equal(phone.selectChoice(state.cursor, "yes"), false);
    }
    assert.deepEqual(state, before);
    assert.deepEqual(read(), before);
    snapshot.story.cursor.commandId = type === "delete_message" ? "reply" : "remove";
    assert.throws(read, { code: "INCOMPATIBLE_STORY" });
  });
}

const savedAt = "2026-12-29T10:00:00Z";
function saves(game, state) {
  return [createCurrentSave(game, state, savedAt), createSlotSave(game, "early", state, savedAt)];
}

function applied(result) {
  assert.equal(result.status, "applied", result.reason);
  return result.state;
}

function step(game, state = createInitialStoryState(game)) {
  return applied(stepStory(game, state, state.cursor));
}

function reject(game, state, reason, cursor = state.cursor) {
  const before = structuredClone(state);
  const result = stepStory(game, state, cursor);
  assert.deepEqual(result, { status: "rejected", state: before, reason });
  assert.equal(result.state, state);
}

function branch(game, answer) {
  const choice = step(game, step(game, step(game)));
  return step(game, applied(selectChoice(game, choice, choice.cursor, answer)));
}

function photoRoute(game) {
  const park = branch(game, "yes");
  const two = step(game, step(game, park));
  const repeat = step(game, two);
  const changed = step(game, repeat);
  const photo = step(game, changed);
  const finish = applied(advanceEpisode(game, photo, "park"));
  return { two, repeat, changed, finish, hidden: step(game, finish) };
}

test("text deletion keeps history and hides prior reactions, including from playback", async () => {
  const game = await load();
  const delivered = step(game);
  assert.equal(selectChoice(game, delivered, delivered.cursor, "yes").reason, "NO_PENDING_CHOICE");
  assert.equal(selectPollOption(game, delivered, delivered.cursor, "group", "question", "yes").reason, "NO_PENDING_POLL");
  const reacted = step(game, delivered);
  reject(game, reacted, "STALE_CURSOR", delivered.cursor);
  assert.equal(reacted.storyMinutes, delivered.storyMinutes + 1);
  assert.deepEqual(getMessageView(game, reacted, "question").reactions,
    [{ actorId: "lev", displayName: "Лев", emoji: "👍🏽" }]);
  const early = createSlotSave(game, "early", reacted, savedAt);
  const removed = step(game, reacted);
  reject(game, removed, "STALE_CURSOR", reacted.cursor);
  assert.equal(removed.messages, delivered.messages);
  assert.equal(removed.variables, delivered.variables);
  assert.equal(removed.storyMinutes, reacted.storyMinutes);
  const placeholder = { ...delivered.messages[0], text: "Сообщение удалено" };
  assert.deepEqual(getMessageView(game, removed, "question"),
    { ...placeholder, deleted: true, canReveal: false });
  assert.equal(getDeletedMessageOriginal(game, removed, "question"), undefined);
  assert.deepEqual((await playback(game, removed)).getChatHistory("group"), [{ ...placeholder, deleted: true, canReveal: false }]);
  const restored = parseSave(game, "slot", serializeSave(game, early)).story;
  assert.equal(getMessageView(game, restored, "question").text, "В парк?");
  assert.equal(getMessageView(game, restored, "question").reactions.length, 1);
});

test("chosen reply reactions replace independently and repeated emoji still advances time", async () => {
  const game = await load();
  const { two, repeat, changed } = photoRoute(game);
  assert.deepEqual(repeat.messageEvents, two.messageEvents);
  assert.equal(repeat.storyMinutes, two.storyMinutes + 3);
  assert.equal(repeat.cursor.commandId, "change");
  assert.equal(changed.messages, two.messages);
  assert.deepEqual(getMessageView(game, two, "going").reactions.map(r => r.emoji), ["❤️", "🙌"]);
  assert.deepEqual(getMessageView(game, changed, "going").reactions.map(r => r.emoji), ["👩🏽‍💻", "🙌"]);
  assert.equal(getMessageView(game, changed, "busy"), undefined);
});

test("photo deletion allows only a separate read, without changing history or gallery", async () => {
  const game = await load();
  const { finish, hidden } = photoRoute(game);
  const before = structuredClone(hidden);
  assert.equal(hidden.messages, finish.messages);
  assert.equal(hidden.storyMinutes, finish.storyMinutes + 2);
  assert.equal(getDeletedMessageOriginal(game, finish, "view"), undefined);
  assert.equal(getMessageView(game, hidden, "view").canReveal, true);
  assert.equal("media_id" in getMessageView(game, hidden, "view"), false);
  const original = getDeletedMessageOriginal(game, hidden, "view");
  assert.deepEqual(original, finish.messages.at(-1));
  assert.equal(original.media_id, "park_view");
  assert.ok(Object.isFrozen(original));
  const phone = await playback(game, hidden);
  assert.equal(phone.getMessageAttachment("group", "view"), undefined);
  assert.deepEqual(phone.getCollection(), (await playback(game, finish)).getCollection());
  assert.equal(phone.getGallery()[0].status, "opened");
  assert.deepEqual(hidden, before);
  const completed = applied(advanceEpisode(game, hidden, "finish"));
  reject(game, completed, "STORY_COMPLETED", finish.cursor);
  assert.deepEqual(createInitialStoryState(game).messageEvents, { deletions: [], reactions: [] });
});

test("the skipped route cannot delete the photo or inherit its facts", async () => {
  const game = await load();
  const skipped = branch(game, "no");
  assert.deepEqual(skipped.visitedEpisodeIds, ["plan", "finish"]);
  reject(game, skipped, "MESSAGE_NOT_DELIVERED");
  assert.equal(getMessageView(game, skipped, "view"), undefined);
  assert.equal(getDeletedMessageOriginal(game, skipped, "view"), undefined);
  assert.equal(getMessageView(game, skipped, "busy").reactions.length, 0);
  const save = createCurrentSave(game, skipped, savedAt);
  save.story.messageEvents = photoRoute(game).hidden.messageEvents;
  assert.throws(() => parseSave(game, "current", JSON.stringify(save)), { code: "INCOMPATIBLE_STORY" });
});

test("runtime rejects deleted targets, including repeat deletion with a different reveal flag", async () => {
  for (const index of [1, 2]) {
    const game = await load(commands => {
      const event = { ...commands[index], id: "repeat" };
      if (index === 2) event.reveal_to_player = true;
      commands.splice(3, 0, event);
    });
    reject(game, step(game, step(game, step(game))), "MESSAGE_DELETED");
  }
});

test("execution rechecks chat, sender, target, emoji, visibility and clock before committing", async () => {
  const game = await load();
  const delivered = step(game);
  const reacted = step(game, delivered);
  const commands = game.chapters[0].episodes[0].commands;
  for (const [index, patch, reason = "INVALID_MESSAGE_EVENT"] of [
    [1, { chat_id: "private" }, "MESSAGE_NOT_DELIVERED"],
    [1, { target_message_id: "going" }, "MESSAGE_NOT_DELIVERED"],
    [1, { sender_id: "player" }], [1, { sender_id: "ira" }], [1, { emoji: "🙂‍🙂" }],
    [2, { sender_id: "lev" }], [2, { reveal_to_player: 1 }],
    [1, { advance_minutes: Number.MAX_SAFE_INTEGER }, "TIME_OVERFLOW"],
    [2, { advance_minutes: Number.MAX_SAFE_INTEGER }, "TIME_OVERFLOW"],
  ]) {
    const original = commands[index];
    commands[index] = { ...original, ...patch };
    reject(game, index === 1 ? delivered : reacted, reason);
    commands[index] = original;
  }
  const park = branch(game, "yes");
  game.chapters[0].episodes[1].commands[0].target_message_id = "busy";
  reject(game, park, "MESSAGE_NOT_DELIVERED");
  game.chats[0].member_ids = ["mira", "lev"];
  reject(game, delivered, "INVALID_MESSAGE_EVENT");
  game.manifest.initial_chat_ids = ["private"];
  commands.splice(0, 1);
  reject(game, createInitialStoryState(game), "CHAT_LOCKED");
});

test("current and slot v1 replay the exact prefix and reject forged event facts", async () => {
  const game = await load();
  const route = photoRoute(game);
  for (const state of [step(game), ...Object.values(route), branch(game, "no")]) {
    for (const save of saves(game, state)) {
      assert.deepEqual(parseSave(game, save.kind, serializeSave(game, save)).story, state);
      const legacy = structuredClone(save);
      delete legacy.story.messageEvents;
      const read = () => parseSave(game, save.kind, JSON.stringify(legacy)).story;
      if (state.messageEvents.reactions.length) assert.throws(read, { code: "INCOMPATIBLE_STORY" });
      else assert.deepEqual(read(), state);
    }
  }
  for (const save of saves(game, route.hidden)) {
    for (const edit of [
      (d, r, s) => { s.messageEvents = null; },
      (d, r, s) => { s.storyMinutes++; },
      (d, r, s) => { s.messages.at(-1).media_id = "other"; },
      (d, r, s) => { s.visitedEpisodeIds.splice(1, 1); },
      d => d.pop(), d => d.push(d[0]), d => d.reverse(),
      d => { d[0].revealToPlayer = true; }, d => { d[1].messageId = "going"; },
      (d, r) => r.pop(), (d, r) => r.push(r[0]), (d, r) => r.reverse(),
      (d, r) => { r[1].actorId = "lev"; }, (d, r) => { r[1].emoji = "❤️"; },
      (d, r) => { r[1].messageId = "view"; }, (d, r) => { r[0].extra = true; },
    ]) {
      const bad = structuredClone(save);
      edit(bad.story.messageEvents.deletions, bad.story.messageEvents.reactions, bad.story);
      assert.throws(() => parseSave(game, bad.kind, JSON.stringify(bad)), { code: "INCOMPATIBLE_STORY" });
      assert.equal(getDeletedMessageOriginal(game, bad.story, "view"), undefined);
    }
  }
});

test("caption and attachment share one reveal permission, new games retain only the collection", async () => {
  const game = await load(commands => {
    commands[0].media_id = "park_view";
    commands[2].reveal_to_player = true;
  });
  const state = step(game, step(game, step(game)));
  const save = createCurrentSave(game, state, savedAt);
  const resumed = restoreSavedSession(game, createProfileSave(game), save);
  assert.deepEqual(getDeletedMessageOriginal(game, resumed.story, "question"), state.messages[0]);
  const phone = await playback(game, resumed.story);
  assert.equal(phone.getChatHistory("group")[0].text, "Сообщение удалено");
  assert.equal(phone.getMessageAttachment("group", "question"), undefined);
  const fresh = restoreSavedSession(game, resumed.profile);
  assert.deepEqual(fresh.profile.collection.openedMediaIds, ["park_view"]);
  assert.deepEqual(fresh.story, createInitialStoryState(game));
  assert.equal(getDeletedMessageOriginal(game, fresh.story, "question"), undefined);
});

test("even a recorded poll is not an eligible message target", async () => {
  const game = await load();
  const commands = game.chapters[0].episodes[0].commands;
  const poll = JSON.parse(await readFile(new URL("../game-v1-polls/plan.json", root), "utf8")).commands[2];
  poll.options.forEach(option => { delete option.vote_effects; delete option.winner_effects; });
  commands[0] = { ...poll, message_id: "question" };
  const initial = createInitialStoryState(game);
  const voted = applied(selectPollOption(game, initial, initial.cursor, "group", "question", "bus"));
  reject(game, voted, "MESSAGE_NOT_DELIVERED");
  commands[1] = { ...commands[2], id: commands[1].id };
  reject(game, voted, "MESSAGE_NOT_DELIVERED");
});

const group = { screen: "chat", chatId: "group" };
function metaAction(phone, messageId) {
  return { chatId: "group", messageId, contextToken: phone.getView().chatContextToken };
}

test("meta viewer pauses the next reaction and never exposes a hidden or stale original", async () => {
  const game = await load(commands => {
    commands[0].media_id = "private_view";
    commands[2].reveal_to_player = true;
  });
  let state = step(game, branch(game, "yes"));
  let now = 0;
  let timer;
  const phone = await playback(game, state, {
    now: () => now, readStory: () => state, commitStory: next => { state = next; },
    schedule(delay, callback) {
      timer = { delay, callback };
      return () => { timer = undefined; };
    },
  });
  phone.update(group, 1, true);
  assert.equal(timer.delay, 400);
  const old = metaAction(phone, "question");
  const history = phone.getChatHistory("group");
  assert.equal(history[0].canReveal, true);
  assert.equal(history[0].reactions, undefined);
  assert.equal(history[0].media_id, undefined);
  assert.equal(phone.getMessageAttachment("group", "question"), undefined);
  assert.equal(JSON.stringify(history).includes("В парк?"), false);
  assert.deepEqual(history[1].reactions.map(r => r.actorId), ["mira"]);
  for (const id of ["going", "busy", "view", "missing"]) {
    assert.equal(phone.openMetaViewer(metaAction(phone, id)), undefined);
  }
  assert.equal(phone.openMetaViewer({ ...old, chatId: "private" }), undefined);
  phone.update({ screen: "home" }, 1, false);
  phone.update(group, 1, false);
  assert.equal(phone.openMetaViewer(old), undefined);
  const before = structuredClone(state);
  const expired = timer.callback;
  now = 125;
  const action = metaAction(phone, "question");
  const token = phone.openMetaViewer(action);
  assert.equal(typeof token, "symbol");
  assert.equal(timer, undefined);
  assert.equal(phone.getView().context.screen, "blocked");
  assert.equal(phone.readMetaViewer(Symbol()), undefined);
  assert.equal(phone.closeMetaViewer(Symbol()), false);
  const view = phone.readMetaViewer(token);
  assert.equal(view.text, "В парк?");
  assert.equal(view.attachment.nsfw, true);
  assert.equal(view.attachment.blur, true);
  assert.equal("path" in view.attachment, false);
  assert.equal(phone.getGalleryResource("private_view"), undefined);
  assert.deepEqual(phone.getCollection().openedMediaIds, []);
  assert.equal(phone.accelerate(state.cursor), false);
  now += 1000;
  expired();
  assert.equal(phone.closeMetaViewer(token), true);
  assert.equal(phone.readMetaViewer(token), undefined);
  assert.equal(phone.openMetaViewer(action), undefined);
  assert.deepEqual(phone.getView().context, group);
  assert.equal(timer.delay, 275);
  assert.deepEqual(state, before);
  const stale = metaAction(phone, "question");
  now += 275;
  timer.callback();
  assert.equal(phone.openMetaViewer(stale), undefined);
  const reactions = () => phone.getChatHistory("group")[1].reactions.map(r => r.emoji);
  assert.deepEqual(reactions(), ["❤️", "🙌"]);
  assert.equal(phone.accelerate(state.cursor), true);
  assert.deepEqual(reactions(), ["❤️", "🙌"]);
  assert.equal(phone.accelerate(state.cursor), true);
  assert.deepEqual(reactions(), ["👩🏽‍💻", "🙌"]);
  const active = phone.openMetaViewer(metaAction(phone, "question"));
  phone.reset();
  assert.equal(phone.readMetaViewer(active), undefined);
  assert.equal(phone.closeMetaViewer(active), false);
});

test("hidden text stays private, last photo preview changes only when deletion fires", async () => {
  const game = await load();
  let state = photoRoute(game).finish;
  let callback;
  const phone = await playback(game, state, {
    readStory: () => state, commitStory: next => { state = next; },
    schedule(delay, run) { callback = run; return () => {}; },
  });
  phone.update(group, 1, false);
  assert.equal(phone.getChatHistory("group").at(-1).media_id, "park_view");
  assert.equal(phone.openMetaViewer(metaAction(phone, "view")), undefined);
  assert.equal(phone.openMetaViewer(metaAction(phone, "question")), undefined);
  assert.equal(phone.accelerate(state.cursor), true);
  const last = phone.getChatHistory("group").at(-1);
  assert.equal(last.text, "Сообщение удалено");
  assert.equal(last.media_id, undefined);
  assert.equal(phone.getMessageAttachment("group", "view"), undefined);
  const token = phone.openMetaViewer(metaAction(phone, "view"));
  assert.equal(phone.readMetaViewer(token).attachment.url, phone.getGalleryResource("park_view").url);
  callback();
  assert.equal(state.status, "episode-completed");
  assert.equal(phone.closeMetaViewer(token), true);
});
