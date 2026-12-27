import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createMessageScheduler } from "../src/message-scheduler.ts";
import { advanceEpisode, createInitialStoryState, getNextStoryCommand, stepStory } from "../src/story-execution.ts";

const root = new URL("./fixtures/game-v1/", import.meta.url);
const episodeFile = "chapters/chapter_01/replies.json";

async function loadChoiceGame(changeEpisode = () => {}, changeChats = () => {}) {
  const edits = new Map([
    ["game.json", (manifest) => {
      manifest.start_episode_id = "replies";
      manifest.chapters[0].episodes[0] = { id: "replies", file: episodeFile };
    }],
    [episodeFile, changeEpisode],
    ["chats.json", changeChats],
  ]);
  return loadValidatedGamePackage({
    async readText(path) {
      const text = await readFile(new URL(path, root), "utf8");
      const edit = edits.get(path);
      if (!edit) return text;
      const data = JSON.parse(text);
      edit(data);
      return JSON.stringify(data);
    },
  });
}

test("loads single and multiple replies in array order with option IDs scoped to each choice", async () => {
  const game = await loadChoiceGame();
  const { commands } = game.chapters[0].episodes[0];
  assert.equal(game.manifest.format_version, 1);
  assert.deepEqual(commands.map(({ type }) => type), ["message", "choice", "choice", "message"]);
  assert.deepEqual(commands[1].options.map(({ id }) => id), ["got_it"]);
  assert.deepEqual(commands[2].options.map(({ id }) => id), ["got_it", "meet_south"]);
});

for (const [label, change, suffix] of [
  ["empty options", (command) => { command.options = []; }, "/options"],
  ["missing command type", (command) => { delete command.type; }, "/type"],
  ["unknown command type", (command) => { command.type = "answer"; }, "/type"],
  ["missing command ID", (command) => { delete command.id; }, "/id"],
  ["missing chat ID", (command) => { delete command.chat_id; }, "/chat_id"],
  ["missing options", (command) => { delete command.options; }, "/options"],
  ["missing option ID", (command) => { delete command.options[0].id; }, "/options/0/id"],
  ["missing message ID", (command) => { delete command.options[0].message_id; }, "/options/0/message_id"],
  ["missing option text", (command) => { delete command.options[0].text; }, "/options/0/text"],
  ["invalid option text", (command) => { command.options[0].text = 42; }, "/options/0/text"],
  ["explicit choice sender", (command) => { command.sender_id = "player"; }, "/sender_id"],
  ["choice delay", (command) => { command.delay_ms = 0; }, "/delay_ms"],
]) {
  test(`rejects ${label} with an exact field path`, async () => {
    await assert.rejects(loadChoiceGame(({ commands }) => change(commands[1])), {
      code: "INVALID_STRUCTURE",
      file: episodeFile,
      fieldPath: `/commands/1${suffix}`,
    });
  });
}

test("reports collisions and missing chat in order, preserving paths to first declarations", async () => {
  await assert.rejects(loadChoiceGame(({ commands: [message, single, multiple, last] }) => {
    single.options[0].message_id = message.message_id;
    multiple.id = single.id;
    multiple.options[1].id = multiple.options[0].id;
    multiple.options[1].message_id = multiple.options[0].message_id;
    multiple.chat_id = "missing_chat";
    last.message_id = multiple.options[0].message_id;
  }), (error) => {
    assert.equal(error.code, "INVALID_SEMANTICS");
    assert.deepEqual(error.errors.map(({ code, file, fieldPath }) => [code, file, fieldPath]), [
      ["DUPLICATE_ID", episodeFile, "/commands/1/options/0/message_id"],
      ["DUPLICATE_ID", episodeFile, "/commands/2/id"],
      ["DUPLICATE_ID", episodeFile, "/commands/2/options/1/id"],
      ["DUPLICATE_ID", episodeFile, "/commands/2/options/1/message_id"],
      ["UNKNOWN_CHAT", episodeFile, "/commands/2/chat_id"],
      ["DUPLICATE_ID", episodeFile, "/commands/3/message_id"],
    ]);
    assert.ok(error.errors[0].message.includes(`${episodeFile}#/commands/0/message_id`));
    assert.ok(error.errors[5].message.includes(`${episodeFile}#/commands/2/options/0/message_id`));
    return true;
  });
});

test("requires the player to belong to the choice chat", async () => {
  await assert.rejects(loadChoiceGame(
    ({ commands }) => { commands[2].chat_id = "other_chat"; },
    (chats) => chats.push({ id: "other_chat", title: "Другой чат", member_ids: ["mira"] }),
  ), (error) => {
    assert.equal(error.code, "INVALID_SEMANTICS");
    assert.deepEqual(error.errors.map(({ code, file, fieldPath }) => [code, file, fieldPath]), [
      ["SENDER_NOT_CHAT_MEMBER", episodeFile, "/commands/2/chat_id"],
    ]);
    return true;
  });
});

for (const choiceId of ["acknowledge", "pick_entrance"]) {
  test(`stops execution and scheduling at ${choiceId}`, async () => {
    const game = await loadChoiceGame(({ commands }) => {
      if (choiceId === "pick_entrance") commands.splice(1, 1);
    });
    let story = createInitialStoryState(game);
    let now = 0;
    const callbacks = [];
    const scheduler = createMessageScheduler(game, {
      now: () => now,
      schedule: (delayMs, callback) => {
        callbacks.push({ delayMs, callback });
        return () => {};
      },
      readStory: () => story,
      commitStory: (state) => { story = state; },
    });

    scheduler.update("park_chat");
    assert.equal(callbacks.length, 1);
    const [timer] = callbacks;
    now += timer.delayMs;
    timer.callback();
    const waiting = story;
    assert.equal(waiting.status, "ready");
    assert.equal(waiting.cursor.commandId, choiceId);
    assert.equal(getNextStoryCommand(game, waiting).type, "choice");
    assert.deepEqual(waiting.messages.map(({ message_id }) => message_id), ["meeting_reminder"]);

    const step = stepStory(game, waiting, waiting.cursor);
    assert.equal(step.status, "rejected");
    assert.equal(step.reason, "CHOICE_REQUIRED");
    assert.strictEqual(step.state, waiting);
    assert.equal(advanceEpisode(game, waiting, waiting.cursor.episodeId).reason, "EPISODE_NOT_COMPLETED");

    timer.callback();
    scheduler.update(null);
    scheduler.update("park_chat", 2);
    assert.equal(scheduler.accelerate(waiting.cursor), false);
    assert.equal(scheduler.send(waiting.cursor), false);
    assert.equal(callbacks.length, 1);
    assert.strictEqual(story, waiting);
  });
}
