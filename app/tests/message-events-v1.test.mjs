import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createCurrentSave, parseSave } from "../src/save-data.ts";
import { createInitialStoryState, stepStory } from "../src/story-execution.ts";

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
  assert.equal(finish.commands[0].target_message_id, park.commands[2].message_id);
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

for (const type of ["delete_message", "set_message_reaction"]) {
  test(type + " blocks playback and save replay at the event boundary", async () => {
    const game = await load(commands => {
      if (type === "delete_message") commands.splice(1, 1);
    });
    const initial = createInitialStoryState(game);
    const state = stepStory(game, initial, initial.cursor).state;
    const before = structuredClone(state);
    const snapshot = createCurrentSave(game, state, "2026-12-29T10:00:00Z");
    const read = () => parseSave(game, "current", JSON.stringify(snapshot)).story;
    assert.deepEqual(stepStory(game, state, state.cursor),
      { status: "rejected", reason: "UNSUPPORTED_MESSAGE_EVENT", state });
    const media = await prepareGameMedia(game, {
      find(path) {
        const url = new URL("../game-v1-media/" + path, root);
        return { url: url.href, readBytes: () => readFile(url) };
      },
    });
    const phone = createPhonePlayback(game, {
      readStory: () => state, commitStory: assert.fail, schedule: assert.fail, now: () => 0, media,
    });
    for (const screen of ["messenger", "chat", "home", "chat"]) {
      phone.update(screen === "chat" ? { screen, chatId: "group" } : { screen }, 2, true);
      const view = phone.getView();
      assert.deepEqual(view.route, { status: "blocked", reason: "UNSUPPORTED_MESSAGE_EVENT" });
      assert.equal(view.choice, undefined);
      assert.equal(view.poll, undefined);
      assert.equal(JSON.stringify(view).includes("В парк?"), false);
      assert.equal(phone.send(state.cursor), false);
      assert.equal(phone.accelerate(state.cursor), false);
      assert.equal(phone.selectChoice(state.cursor, "yes"), false);
    }
    assert.deepEqual(state, before);
    assert.deepEqual(read(), before);
    snapshot.story.cursor.commandId = type === "delete_message" ? "reply" : "remove";
    assert.throws(read, { code: "INCOMPATIBLE_STORY" });
  });
}
