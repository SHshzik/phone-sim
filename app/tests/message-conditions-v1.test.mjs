import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { findChoiceSeries } from "../src/choice-series.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
import { parseSave } from "../src/save-data.ts";
import { createInitialStoryState, getDeletedMessageOriginal, getMessageView, isValidStoryState, selectChoice, stepStory } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1-transfers/", import.meta.url);
const savedAt = "2026-12-30T00:00:00Z";
const condition = { variable_id: "agreed", op: "eq", value: true };
const message = (id, fields = {}) => ({
  id, type: "message", message_id: id, chat_id: "planning", sender_id: "mira", text: id, ...fields,
});
const choice = id => ({
  id, type: "choice", chat_id: "planning",
  options: [{ id: "yes", message_id: id + "_message", text: id }],
});
const reaction = {
  id: "react", type: "set_message_reaction", chat_id: "planning", sender_id: "mira",
  target_message_id: "greet_agreed", emoji: "👍",
};
const deletion = {
  id: "delete", type: "delete_message", chat_id: "planning", sender_id: "mira",
  target_message_id: "greet_agreed", reveal_to_player: true,
};

function load(edit, { splitChapter = false } = {}) {
  return loadValidatedGamePackage({
    async readText(file) {
      const raw = await readFile(new URL(file, fixture), "utf8");
      if (file === "game.json" && splitChapter) {
        const manifest = JSON.parse(raw);
        const [start] = manifest.chapters[0].episodes.splice(0, 1);
        manifest.chapters.unshift({ id: "opening", episodes: [start] });
        return JSON.stringify(manifest);
      }
      if (file !== "start.json") return raw;
      const episode = JSON.parse(raw);
      episode.commands = edit(episode.commands[0]);
      return JSON.stringify(episode);
    },
  });
}

function scene(reply, fields = {}) {
  return [
    message("intro"), reply,
    message("greet_agreed", { condition, media_id: "park", delay_ms: 450, advance_minutes: 3, ...fields }),
    message("greet_undecided", { condition: { ...condition, value: false } }),
    message("common"),
  ];
}

test("shares branch comparisons and retains ordinary messages, timing, media and event references", async () => {
  const conditions = [
    { ...condition, op: "ne" },
    { variable_id: "place", op: "eq", value: "Парк" },
    { variable_id: "place", op: "ne", value: "Парк" },
    ...["eq", "ne", "gt", "gte", "lt", "lte"].map(op => ({ variable_id: "trust", op, value: 2 })),
  ];
  const game = await load(reply => [
    ...scene(reply), reaction, deletion, ...conditions.map((condition, i) => message(`compare_${i}`, { condition })),
  ]);
  const commands = game.chapters[0].episodes[0].commands;
  assert.equal(commands[0].condition, undefined);
  assert.deepEqual(commands.slice(2, 5), scene(commands[1]).slice(2, 5));
  assert.deepEqual(commands.slice(5, 7), [reaction, deletion]);
  assert.deepEqual(commands.slice(7).map(command => command.condition), conditions);
});

test("validates the condition shape and disallows it on choices, options and events", async () => {
  for (const [invalid, pointer] of [
    [null, ""], ["agreed", ""], [[condition], ""],
    [{ op: "eq", value: true }, "/variable_id"],
    [{ variable_id: "agreed", op: "eq" }, "/value"],
    [{ ...condition, op: "and" }, "/op"],
    [{ ...condition, extra: true }, "/extra"],
    [{ ...condition, value: { script: "true" } }, "/value"],
    [{ ...condition, value: Number.MAX_SAFE_INTEGER + 1 }, "/value"],
    [{ ...condition, op: "gt", value: 1.5 }, "/value"],
    [{ ...condition, op: "gt" }, "/value"],
  ]) {
    await assert.rejects(load(() => [message("invalid", { condition: invalid })]), {
      code: "INVALID_STRUCTURE", file: "start.json", fieldPath: `/commands/0/condition${pointer}`,
    });
  }
  for (const [command, pointer] of [
    [{ ...choice("reply"), condition }, "/condition"],
    [{ ...choice("reply"), options: [{ ...choice("reply").options[0], condition }] }, "/options/0/condition"],
    [{ ...reaction, condition }, "/condition"],
  ]) {
    await assert.rejects(load(() => [command]), {
      code: "INVALID_STRUCTURE", file: "start.json", fieldPath: `/commands/0${pointer}`,
    });
  }
});

test("preserves semantic diagnostics for variables, media and message references", async () => {
  for (const [commands, code, path] of [
    [[message("a", { condition: { ...condition, variable_id: "missing" } })], "UNKNOWN_VARIABLE", "/commands/0/condition/variable_id"],
    [[message("a", { condition: { ...condition, value: "true" } })], "INVALID_VARIABLE_CONDITION", "/commands/0/condition/value"],
    [[message("a", { condition: { variable_id: "place", op: "gt", value: 0 } })], "INVALID_VARIABLE_CONDITION", "/commands/0/condition/op"],
    [[message("a", { condition, media_id: "missing" })], "UNKNOWN_MEDIA", "/commands/0/media_id"],
    [[message("greet_agreed", { condition }), { ...reaction, target_message_id: "missing" }], "UNKNOWN_MESSAGE", "/commands/1/target_message_id"],
    [[reaction, message("greet_agreed", { condition })], "INVALID_MESSAGE_TARGET", "/commands/0/target_message_id"],
    [[message("greet_agreed", { condition }), message("b", { message_id: "greet_agreed" })], "DUPLICATE_ID", "/commands/1/message_id"],
  ]) {
    await assert.rejects(load(() => commands), error => {
      assert.equal(error.code, "INVALID_SEMANTICS");
      assert.deepEqual(error.errors.map(({ code, file, fieldPath }) => [code, file, fieldPath]), [[code, "start.json", path]]);
      return true;
    });
  }
});

function loadScene() {
  return loadValidatedGamePackage({
    async readText(file) {
      const read = path => readFile(new URL(path, fixture), "utf8");
      if (file === "start.json") return read("conditional-scene.json");
      if (file !== "game.json") return read(file);
      const manifest = JSON.parse(await read(file));
      manifest.chapters = [{ id: "evening", episodes: [manifest.chapters[0].episodes[0]] }];
      return JSON.stringify(manifest);
    },
  });
}

async function setup(game) {
  const media = await prepareGameMedia(game, {
    find: file => ({ url: new URL(file, fixture).href, readBytes: () => readFile(new URL(file, fixture)) }),
  });
  const files = new Map();
  const timers = new Map();
  let time = 0;
  const repository = createSaveRepository({
    async read(address) { return files.get(address.slotId ?? address.kind) ?? null; },
    async write(address, contents) { files.set(address.slotId ?? address.kind, contents); },
    async listSlots() { return []; },
  });
  const opened = await openPersistentSession(game, {
    media, repository, savedAt: () => savedAt, now: () => time,
    schedule(delay, callback) {
      timers.set(callback, delay);
      return () => timers.delete(callback);
    },
  });
  assert.equal(opened.status, "ready");
  return {
    session: opened.session,
    files,
    timers,
    tick(delay) {
      assert.deepEqual([...timers.values()], [delay]);
      const [callback] = timers.keys();
      timers.delete(callback);
      time += delay;
      callback();
      callback();
    },
  };
}

const planning = { screen: "chat", chatId: "planning" };
const walk = { screen: "chat", chatId: "walk" };
for (const option of ["agree", "discuss"]) {
  test(`plays the shared scene and restores its historical conditions after ${option}`, async () => {
    const game = await loadScene();
    const { session, files, timers, tick } = await setup(game);
    const story = session.getStory;
    const ids = () => story().messages.map(message => message.message_id);
    const agree = option === "agree";
    const startMinutes = story().storyMinutes;
    assert.equal(timers.size, 0);
    session.activate({ screen: "messenger" });
    assert.equal(session.getView().route.status, "idle");
    tick(0);
    assert.deepEqual(ids(), []);
    assert.deepEqual(story().availableChatIds, ["planning"]);
    assert.equal(story().storyMinutes, startMinutes);
    session.activate(planning);
    assert.deepEqual([...timers.values()], [400]);
    assert.equal(session.accelerate(story().cursor), true);
    assert.equal(timers.size, 0);
    await session.saveSlot("before_choice");
    session.setSettings({ ...session.getSettings(), autoReplies: true });
    assert.equal(timers.size, 0);
    assert.equal(session.selectChoice(story().cursor, option), true);
    tick(0); // unlock walk
    await session.saveSlot("before_condition");
    assert.equal(story().cursor.commandId, "greet_agreed");
    assert.equal(session.getView().route.chat.id, agree ? "walk" : "planning");

    if (agree) {
      assert.equal(timers.size, 0);
      session.activate(walk);
      assert.deepEqual([...timers.values()], [450]);
      const [stale] = timers.keys();
      session.activate({ screen: "blocked" });
      stale();
      assert.equal(story().cursor.commandId, "greet_agreed");
      assert.equal(session.isMessageRead("greet_agreed"), false);
      assert.equal(timers.size, 0);
      session.activate(walk);
      assert.equal(session.accelerate(story().cursor), true);
      stale();
      assert.equal(story().messages.at(-1).sentAtMinutes, startMinutes + 3);
      assert.deepEqual(session.getCollection().openedMediaIds, ["park"]);
      assert.equal(session.getView().route.chat.id, "walk");
      tick(0); // skip the alternative in planning
      assert.equal(timers.size, 0);
      session.activate(planning);
    } else {
      const [stale] = timers.keys();
      assert.equal(session.accelerate(story().cursor), false);
      session.activate(walk);
      stale();
      assert.equal(timers.size, 0);
      session.activate({ screen: "home" });
      assert.equal(timers.size, 0);
      session.activate(planning);
      stale();
      tick(0);
      assert.equal(story().storyMinutes, startMinutes);
      assert.equal(story().cursor.commandId, "greet_undecided");
      assert.deepEqual(session.getCollection().openedMediaIds, []);
      await session.saveSlot("after_skip");
      tick(350);
      assert.equal(story().messages.at(-1).sentAtMinutes, startMinutes + 2);
    }
    await session.saveSlot("after_delivery");
    if (agree) {
      tick(0); // numeric true
      tick(0); // string false
    } else {
      tick(0); // numeric false
      tick(0); // string true
    }
    tick(0); // later changes variables for both routes
    tick(0); // common
    assert.deepEqual(story().variables, { trust: 0, agreed: true, place: "Площадь" });
    const expected = agree
      ? ["intro", "agree_reply", "greet_agreed", "numeric", "common"]
      : ["intro", "discuss_reply", "greet_undecided", "string", "common"];
    assert.deepEqual(ids(), expected);
    assert.equal(story().storyMinutes, startMinutes + (agree ? 4 : 3));
    assert.equal(isValidStoryState(game, story()), true);
    tick(0); // skip the last command
    assert.equal(story().status, "episode-completed");
    tick(0);
    assert.equal(story().status, "story-completed");
    assert.deepEqual(ids(), expected);
    await session.flush();
    assert.deepEqual(parseSave(game, "profile", files.get("profile")).readMessageIds, expected);
    for (const id of ["agree_reply", "discuss_reply", "greet_agreed", "greet_undecided", "numeric", "string"]) {
      assert.equal(session.isMessageRead(id), expected.includes(id));
    }
    const current = files.get("current");
    assert.deepEqual(parseSave(game, "current", current).story, story());

    const delivered = agree ? "greet_agreed" : "greet_undecided";
    const skipped = agree ? "greet_undecided" : "greet_agreed";
    const forged = JSON.parse(current);
    forged.story.messages.find(message => message.message_id === delivered).message_id = skipped;
    assert.throws(() => parseSave(game, "current", JSON.stringify(forged)), { code: "INCOMPATIBLE_STORY" });
    forged.story.messages = story().messages.filter(message => message.message_id !== delivered);
    assert.throws(() => parseSave(game, "current", JSON.stringify(forged)), { code: "INCOMPATIBLE_STORY" });

    await session.loadSlot("after_delivery");
    assert.equal(ids().includes(delivered), true);
    if (!agree) {
      await session.loadSlot("after_skip");
      assert.equal(story().cursor.commandId, "greet_undecided");
      assert.equal(ids().includes(skipped), false);
    }
    await session.loadSlot("before_condition");
    assert.equal(story().cursor.commandId, "greet_agreed");
    assert.deepEqual(session.getCollection().openedMediaIds, agree ? ["park"] : []);
    await session.loadSlot("before_choice");
    session.activate(planning);
    assert.equal(session.selectChoice(story().cursor, agree ? "discuss" : "agree"), true);
    tick(0);
    assert.equal(session.getView().route.chat.id, agree ? "planning" : "walk");
  });
}

test("only delivered conditional targets can be reacted to, deleted or revealed", async () => {
  for (const event of [reaction, deletion]) {
    const game = await load(reply => [
      reply, message("greet_agreed", { condition, advance_minutes: 2 }),
      { ...event, advance_minutes: 3 },
    ]);
    for (const option of ["agree", "discuss"]) {
      let story = createInitialStoryState(game);
      story = selectChoice(game, story, story.cursor, option).state;
      const greeting = stepStory(game, story, story.cursor);
      assert.equal(greeting.status, "applied");
      const result = stepStory(game, greeting.state, greeting.state.cursor);
      if (option === "discuss") {
        assert.deepEqual(result, { status: "rejected", state: greeting.state, reason: "MESSAGE_NOT_DELIVERED" });
        assert.equal(getMessageView(game, result.state, "greet_agreed"), undefined);
        assert.equal(getDeletedMessageOriginal(game, result.state, "greet_agreed"), undefined);
      } else {
        assert.equal(result.status, "applied");
        assert.equal(result.state.storyMinutes, story.storyMinutes + 5);
        assert.equal(isValidStoryState(game, result.state), true);
        if (event === deletion) {
          assert.equal(getDeletedMessageOriginal(game, result.state, "greet_agreed")?.text, "greet_agreed");
        } else {
          assert.equal(result.state.messageEvents.reactions.length, 1);
        }
      }
    }
  }
});

test("conditional scripted sends require a true condition and the active target chat", async () => {
  const game = await load(() => [
    message("skip", { sender_id: "player", condition }),
    message("send", { sender_id: "player", condition: { ...condition, value: false }, advance_minutes: 4 }),
  ]);
  const { session, tick } = await setup(game);
  session.activate({ screen: "messenger" });
  assert.equal(session.send(session.getStory().cursor), false);
  tick(0);
  assert.equal(session.send(session.getStory().cursor), false);
  session.activate(planning);
  assert.equal(session.send(session.getStory().cursor), true);
  assert.equal(session.getStory().messages[0].message_id, "send");
});

test("a chapter of only false conditions advances from the messenger without opening its target", async () => {
  const game = await load(() => [
    message("first_skip", { chat_id: "walk", condition, advance_minutes: 1 }),
    message("second_skip", { chat_id: "walk", condition, advance_minutes: 2 }),
  ], { splitChapter: true });
  const { session, tick } = await setup(game);
  const minutes = session.getStory().storyMinutes;
  session.activate({ screen: "messenger" });
  tick(0);
  assert.equal(session.getStory().cursor.commandId, "second_skip");
  tick(0);
  assert.equal(session.getStory().status, "episode-completed");
  tick(0);
  assert.equal(session.getStory().cursor.episodeId, "agreement");
  assert.deepEqual(session.getStory().messages, []);
  assert.deepEqual(session.getStory().availableChatIds, ["planning"]);
  assert.equal(session.getStory().storyMinutes, minutes);
});

test("a conditional message is a boundary between neighboring singleton replies", async () => {
  const game = await load(() => [
    choice("first"), choice("second"), message("conditional", { condition }), choice("third"), choice("fourth"),
  ]);
  assert.deepEqual(findChoiceSeries(game).map(series => series.commands.map(({ id }) => id)), [
    ["first", "second"], ["third", "fourth"],
  ]);
});
