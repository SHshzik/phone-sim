import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { findChoiceSeries } from "../src/choice-series.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
import { parseSave } from "../src/save-data.ts";
import { isValidStoryState, stepStory } from "../src/story-execution.ts";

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

function load(edit) {
  return loadValidatedGamePackage({
    async readText(file) {
      const raw = await readFile(new URL(file, fixture), "utf8");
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

for (const [option, matches, sender_id] of [["agree", true, "mira"], ["discuss", false, "player"]]) {
  test(`stops before an unimplemented condition (would match: ${matches})`, async () => {
    const game = await load(reply => scene(reply, { sender_id }));
    const media = await prepareGameMedia(game, {
      find: file => ({ url: new URL(file, fixture).href, readBytes: () => readFile(new URL(file, fixture)) }),
    });
    const files = new Map();
    const timers = new Set();
    let writes = 0;
    const repository = createSaveRepository({
      async read(address) { return files.get(address.slotId ?? address.kind) ?? null; },
      async write(address, contents) {
        files.set(address.slotId ?? address.kind, contents);
        writes++;
      },
      async listSlots() { return []; },
    });
    const opened = await openPersistentSession(game, {
      media, repository, savedAt: () => savedAt, now: () => 0,
      schedule(_, callback) {
        timers.add(callback);
        return () => timers.delete(callback);
      },
    });
    assert.equal(opened.status, "ready");
    const { session } = opened;
    const chat = { screen: "chat", chatId: "planning" };
    session.activate(chat);
    assert.equal(timers.size, 1);
    const [stale] = timers;
    assert.equal(session.accelerate(session.getStory().cursor), true);
    assert.equal(timers.size, 0);
    assert.equal(session.selectChoice(session.getStory().cursor, option), true);
    const stopped = session.getStory();
    assert.equal(stopped.variables.agreed, matches);
    assert.equal(stopped.cursor.commandId, "greet_agreed");
    assert.equal(timers.size, 0);
    await session.flush();
    const writesBeforeAttempt = writes;
    stale();
    assert.deepEqual(session.getView().route, { status: "blocked", reason: "UNSUPPORTED_MESSAGE_CONDITION" });
    assert.deepEqual(stepStory(game, stopped, stopped.cursor), {
      status: "rejected", state: stopped, reason: "UNSUPPORTED_MESSAGE_CONDITION",
    });
    const attempt = matches ? session.accelerate : session.send;
    assert.equal(attempt(stopped.cursor), false);
    assert.equal(session.getRejection(), "UNSUPPORTED_MESSAGE_CONDITION");
    assert.equal(session.getStory(), stopped);
    assert.deepEqual(session.getCollection().openedMediaIds, []);
    await session.flush();
    assert.equal(writes, writesBeforeAttempt);
    const current = files.get("current");
    assert.deepEqual(parseSave(game, "current", current).story, stopped);
    await session.saveSlot("at_condition");
    assert.deepEqual(parseSave(game, "slot", files.get("at_condition")).story, stopped);
    const forged = {
      ...stopped, cursor: { ...stopped.cursor, commandId: "greet_undecided" },
    };
    assert.equal(isValidStoryState(game, forged), false);
    const unconditional = await load(reply => {
      const commands = scene(reply, { sender_id });
      delete commands[2].condition;
      return commands;
    });
    const delivered = stepStory(unconditional, stopped, stopped.cursor);
    assert.equal(delivered.status, "applied");
    assert.equal(isValidStoryState(game, delivered.state), false);
    await session.loadSlot("at_condition");
    session.activate(chat);
    assert.equal(timers.size, 0);
    assert.equal(files.get("current"), current);
  });
}

test("a conditional message is a boundary between neighboring singleton replies", async () => {
  const game = await load(() => [
    choice("first"), choice("second"), message("conditional", { condition }), choice("third"), choice("fourth"),
  ]);
  assert.deepEqual(findChoiceSeries(game).map(series => series.commands.map(({ id }) => id)), [
    ["first", "second"], ["third", "fourth"],
  ]);
});
