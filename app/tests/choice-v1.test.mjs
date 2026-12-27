import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createMessageScheduler } from "../src/message-scheduler.ts";
import {
  advanceEpisode, createInitialStoryState, getNextStoryCommand, getPendingChoice, selectChoice, stepStory,
} from "../src/story-execution.ts";

const root = new URL("./fixtures/game-v1/", import.meta.url);
const episodeFile = "chapters/chapter_01/replies.json";

async function loadChoiceGame(changeEpisode = () => {}, changeChats = () => {}, changeManifest = () => {}) {
  const edits = new Map([
    ["game.json", (manifest) => {
      manifest.start_episode_id = "replies";
      manifest.chapters[0].episodes[0] = { id: "replies", file: episodeFile };
      changeManifest(manifest);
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

const roundTrip = (state) => JSON.parse(JSON.stringify(state));

function expectRejection(result, reason, state) {
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, reason);
  assert.strictEqual(result.state, state);
}

for (const optionId of ["got_it", "meet_south"]) {
  test(`applies the single reply and then ${optionId} across serialized states`, async () => {
    const game = await loadChoiceGame(({ commands }) => {
      commands[1].advance_minutes = 2;
      commands[2].advance_minutes = 7;
    });
    const initial = createInitialStoryState(game);
    expectRejection(selectChoice(game, initial, initial.cursor, optionId), "NO_PENDING_CHOICE", initial);
    const waiting = roundTrip(stepStory(game, initial, initial.cursor).state);
    const single = getPendingChoice(game, waiting);
    assert.deepEqual(single, {
      cursor: { episodeId: "replies", commandId: "acknowledge" },
      chat_id: "park_chat",
      options: [{ id: "got_it", message_id: "meeting_acknowledgement", text: "Понял." }],
    });
    expectRejection(selectChoice(game, waiting, waiting.cursor, "missing"), "UNKNOWN_OPTION", waiting);
    const acknowledged = selectChoice(game, waiting, single.cursor, "got_it");
    assert.equal(acknowledged.status, "applied");
    assert.deepEqual(acknowledged.state.messages[1], {
      chat_id: "park_chat", sender_id: "player", message_id: "meeting_acknowledgement", text: "Понял.",
      sentAtMinutes: 542,
    });
    assert.equal(waiting.messages.length, 1);
    const multipleState = roundTrip(acknowledged.state);
    // Both choices have a got_it option, so only checking the option ID could send twice.
    expectRejection(selectChoice(game, multipleState, single.cursor, "got_it"), "STALE_CURSOR", multipleState);

    const multiple = getPendingChoice(game, multipleState);
    assert.deepEqual(multiple.options.map(({ id }) => id), ["got_it", "meet_south"]);
    const option = multiple.options.find(({ id }) => id === optionId);
    const selected = selectChoice(game, multipleState, multiple.cursor, option.id);
    assert.equal(selected.status, "applied");
    const after = roundTrip(selected.state);
    assert.deepEqual(after.messages, [
      ...multipleState.messages,
      { chat_id: "park_chat", sender_id: "player", message_id: option.message_id, text: option.text, sentAtMinutes: 549 },
    ]);
    assert.equal(after.storyMinutes, 549);
    assert.equal(getPendingChoice(game, after), undefined);
    expectRejection(selectChoice(game, after, multiple.cursor, option.id), "STALE_CURSOR", after);
    const invalid = roundTrip(after);
    invalid.messages[2].message_id = "meeting_reminder";
    expectRejection(stepStory(game, invalid, invalid.cursor), "INVALID_CURSOR", invalid);

    const completed = stepStory(game, after, after.cursor);
    assert.equal(completed.status, "applied");
    assert.equal(completed.state.status, "episode-completed");
    assert.equal(completed.state.messages.at(-1).message_id, "meeting_confirmation");
  });
}

test("a choice at the end completes the episode and still requires a separate transition", async () => {
  const game = await loadChoiceGame(({ commands }) => { commands.splice(2); });
  const initial = createInitialStoryState(game);
  const waiting = stepStory(game, initial, initial.cursor).state;
  const result = selectChoice(game, waiting, waiting.cursor, "got_it");
  assert.equal(result.status, "applied");
  const completed = roundTrip(result.state);
  assert.equal(completed.status, "episode-completed");
  assert.deepEqual(completed.cursor, { episodeId: "replies", commandId: null });
  expectRejection(selectChoice(game, completed, waiting.cursor, "got_it"), "EPISODE_COMPLETED", completed);
  const end = advanceEpisode(game, completed, completed.cursor.episodeId);
  assert.equal(end.status, "applied");
  assert.equal(end.state.status, "story-completed");
  assert.strictEqual(end.state.messages, completed.messages);
  expectRejection(selectChoice(game, end.state, waiting.cursor, "got_it"), "STORY_COMPLETED", end.state);
});

test("the next episode accepts the restored history of a non-first option", async () => {
  const game = await loadChoiceGame(
    ({ commands }) => { commands.splice(3); },
    undefined,
    (manifest) => manifest.chapters[0].episodes.push({
      id: "introduction", file: "chapters/chapter_01/introduction.json",
    }),
  );
  const initial = createInitialStoryState(game);
  const single = stepStory(game, initial, initial.cursor).state;
  const multiple = selectChoice(game, single, single.cursor, "got_it").state;
  const completed = roundTrip(selectChoice(game, multiple, multiple.cursor, "meet_south").state);
  const next = advanceEpisode(game, completed, completed.cursor.episodeId);
  assert.equal(next.status, "applied");
  assert.equal(next.state.cursor.episodeId, "introduction");
  const restored = roundTrip(next.state);
  const step = stepStory(game, restored, restored.cursor);
  assert.equal(step.status, "applied");
  assert.deepEqual(step.state.messages.map(({ message_id }) => message_id), [
    "meeting_reminder", "meeting_acknowledgement", "meet_south", "park_invitation",
  ]);
});

function setupChoiceScheduler(game) {
  const initial = createInitialStoryState(game);
  let state = stepStory(game, initial, initial.cursor).state;
  const pending = new Set();
  const scheduler = createMessageScheduler(game, {
    now: () => 0,
    schedule: (delayMs, callback) => {
      const timer = { delayMs, callback };
      pending.add(timer);
      return () => pending.delete(timer);
    },
    readStory: () => state,
    commitStory: (next) => { state = next; },
  });
  return {
    scheduler, pending, readStory: () => state,
    replaceStory: (next) => { state = next; },
    tick: () => {
      for (const timer of [...pending]) {
        if (timer.delayMs === 0 && pending.delete(timer)) timer.callback();
      }
    },
  };
}

test("manual selection requires the active chat and schedules the following incoming message", async () => {
  const game = await loadChoiceGame();
  const { scheduler, pending, readStory } = setupChoiceScheduler(game);
  const waiting = readStory();
  scheduler.update("another_chat");
  assert.equal(scheduler.selectChoice(waiting.cursor, "got_it"), false);
  scheduler.update("park_chat");
  assert.equal(pending.size, 0);
  assert.equal(scheduler.selectChoice(waiting.cursor, "missing"), false);
  assert.strictEqual(readStory(), waiting);
  assert.equal(scheduler.selectChoice(waiting.cursor, "got_it"), true);
  assert.equal(scheduler.selectChoice(waiting.cursor, "got_it"), false);
  assert.equal(readStory().messages.length, 2);
  assert.equal(pending.size, 0);
  assert.equal(scheduler.selectChoice(readStory().cursor, "meet_south"), true);
  assert.equal(readStory().cursor.commandId, "confirm_next_step");
  assert.equal(pending.size, 1);
  assert.equal([...pending][0].delayMs, 1000);
});

test("auto-reply pauses outside the chat, follows settings, and stops at multiple options", async () => {
  const { scheduler, pending, readStory, tick } = setupChoiceScheduler(await loadChoiceGame());
  const waiting = readStory();
  scheduler.update("another_chat", 1, { autoReplies: true });
  assert.equal(pending.size, 0);
  scheduler.update("park_chat");
  const [beforePause] = pending;
  assert.equal(beforePause.delayMs, 0);
  scheduler.update(null);
  assert.equal(pending.size, 0);
  beforePause.callback();
  assert.strictEqual(readStory(), waiting);

  scheduler.update("park_chat");
  const [beforeDisable] = pending;
  scheduler.update("park_chat", 1, { autoReplies: false });
  assert.equal(pending.size, 0);
  beforeDisable.callback();
  assert.strictEqual(readStory(), waiting);

  scheduler.update("park_chat", 1, { autoReplies: true });
  beforePause.callback();
  assert.strictEqual(readStory(), waiting);
  assert.equal(scheduler.accelerate(waiting.cursor), false);
  assert.equal(scheduler.send(waiting.cursor), false);
  tick();
  assert.equal(readStory().messages.length, 2);
  assert.equal(scheduler.selectChoice(waiting.cursor, "got_it"), false);
  assert.equal(readStory().cursor.commandId, "pick_entrance");
  assert.equal(pending.size, 0);
});

test("manual reply and external cursor changes invalidate queued auto-replies", async () => {
  const game = await loadChoiceGame();
  for (const manual of [true, false]) {
    const { scheduler, pending, readStory, replaceStory, tick } = setupChoiceScheduler(game);
    const waiting = readStory();
    scheduler.update("park_chat", 1, { autoReplies: true });
    const [queued] = pending;
    if (manual) {
      assert.equal(scheduler.selectChoice(waiting.cursor, "got_it"), true);
      assert.equal(pending.size, 0);
      queued.callback();
    } else {
      replaceStory(selectChoice(game, waiting, waiting.cursor, "got_it").state);
      tick();
    }
    assert.equal(pending.size, 0);
    assert.deepEqual(readStory().messages.map(({ message_id }) => message_id), [
      "meeting_reminder", "meeting_acknowledgement",
    ]);
    assert.equal(readStory().cursor.commandId, "pick_entrance");
  }
});

test("consecutive single-option replies each take a separate timer tick", async () => {
  const game = await loadChoiceGame(({ commands }) => { commands[2].options.splice(1); });
  const { scheduler, pending, readStory, tick } = setupChoiceScheduler(game);
  scheduler.update("park_chat", 1, { autoReplies: true });
  assert.equal(readStory().messages.length, 1);
  tick();
  assert.equal(readStory().messages.length, 2);
  assert.equal(readStory().cursor.commandId, "pick_entrance");
  assert.equal(pending.size, 1);
  tick();
  assert.deepEqual(readStory().messages.map(({ message_id }) => message_id), [
    "meeting_reminder", "meeting_acknowledgement", "meet_north",
  ]);
  assert.equal(readStory().cursor.commandId, "confirm_next_step");
});
