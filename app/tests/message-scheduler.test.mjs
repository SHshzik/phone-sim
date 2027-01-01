import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createMessageScheduler } from "../src/message-scheduler.ts";
import { advanceEpisode, createInitialStoryState, stepStory } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1/", import.meta.url);
const introFile = "chapters/chapter_01/introduction.json";
const chat = "park_chat";

async function loadGame(edit = () => {}) {
  const episode = JSON.parse(await readFile(new URL(introFile, fixture), "utf8"));
  edit(episode.commands);
  return loadValidatedGamePackage({
    readText: (path) => path === introFile
      ? Promise.resolve(JSON.stringify(episode))
      : readFile(new URL(path, fixture), "utf8"),
  });
}

function fakeClock() {
  let now = 0;
  const pending = new Set();
  return {
    now: () => now,
    pending,
    schedule(delay, callback) {
      const timer = { due: now + delay, callback };
      pending.add(timer);
      return () => pending.delete(timer);
    },
    tick(elapsed) {
      now += elapsed;
      // Only run callbacks that were already queued before this turn.
      for (const timer of [...pending]) {
        if (timer.due <= now && pending.delete(timer)) timer.callback();
      }
    },
  };
}

function freeze(data) {
  if (data !== null && typeof data === "object") {
    Object.values(data).forEach(freeze);
    Object.freeze(data);
  }
  return data;
}

function setup(game, settings = {}) {
  const clock = fakeClock();
  let state = freeze(createInitialStoryState(game));
  const replaceStory = (next) => { state = freeze(next); };
  const scheduler = createMessageScheduler(freeze(game), {
    now: clock.now,
    schedule: clock.schedule,
    readStory: () => state,
    commitStory: replaceStory,
    ...settings,
  });
  return { clock, scheduler, readStory: () => state, replaceStory };
}

test("uses command delay and applies changed speed to the next wait", async () => {
  const game = await loadGame(([first, second]) => { second.sender_id = first.sender_id; });
  const { clock, scheduler, readStory } = setup(game, { defaultDelayMs: 200 });
  scheduler.update(chat, 2);
  clock.tick(299);
  assert.equal(readStory().messages.length, 0);
  scheduler.update(chat, 0.5);
  clock.tick(1);
  assert.equal(readStory().messages.length, 1);
  clock.tick(399);
  assert.equal(readStory().messages.length, 1);
  clock.tick(1);
  assert.equal(readStory().messages.length, 2);
  assert.equal(readStory().status, "episode-completed");
  assert.equal(clock.pending.size, 0);
});

test("freezes the remaining delay while hidden or in a different chat", async () => {
  const { clock, scheduler, readStory } = setup(await loadGame());
  scheduler.update("another_chat");
  const cursor = readStory().cursor;
  assert.equal(clock.pending.size, 0);
  assert.equal(scheduler.accelerate(cursor), false);
  clock.tick(10_000);
  scheduler.update(chat);
  clock.tick(200);
  const [cancelled] = clock.pending;
  scheduler.update(null);
  assert.equal(clock.pending.size, 0);
  assert.equal(scheduler.accelerate(cursor), false);
  clock.tick(10_000);
  scheduler.update(chat);
  clock.tick(150);
  scheduler.update("another_chat");
  clock.tick(10_000);
  scheduler.update(chat);
  cancelled.callback();
  clock.tick(249);
  assert.equal(readStory().messages.length, 0);
  clock.tick(1);
  assert.equal(readStory().messages.length, 1);
});

test("click before timeout applies once and only explicit send can apply the outgoing message", async () => {
  const { clock, scheduler, readStory } = setup(await loadGame());
  scheduler.update(chat);
  const firstCursor = readStory().cursor;
  const [timer] = clock.pending;
  assert.equal(scheduler.send(firstCursor), false);
  assert.equal(scheduler.accelerate(firstCursor), true);
  timer.callback();
  assert.equal(scheduler.accelerate(firstCursor), false);
  clock.tick(10_000);
  assert.equal(clock.pending.size, 0);
  assert.equal(readStory().messages.length, 1);
  const outgoingCursor = readStory().cursor;
  assert.equal(scheduler.accelerate(outgoingCursor), false);
  scheduler.update(null);
  assert.equal(scheduler.send(outgoingCursor), false);
  scheduler.update(chat);
  assert.equal(scheduler.send(outgoingCursor), true);
  assert.equal(scheduler.send(outgoingCursor), false);
  assert.deepEqual(readStory().messages.map(({ message_id }) => message_id), ["park_invitation", "park_confirmation"]);
});

test("zero-delay messages each wait for a separate callback and stale clicks are rejected", async () => {
  const game = await loadGame(([first, second]) => {
    first.delay_ms = 0;
    second.delay_ms = 0;
    second.sender_id = first.sender_id;
  });
  const { clock, scheduler, readStory } = setup(game);
  const firstCursor = readStory().cursor;
  scheduler.update(chat);
  assert.equal(readStory().messages.length, 0);
  clock.tick(0);
  assert.equal(readStory().messages.length, 1);
  assert.equal(scheduler.accelerate(firstCursor), false);
  clock.tick(0);
  assert.equal(readStory().messages.length, 2);
  assert.equal(clock.pending.size, 0);
});

test("reset invalidates the same cursor and an external step invalidates the old cursor", async () => {
  const game = await loadGame(([first, second]) => { second.sender_id = first.sender_id; });
  const { clock, scheduler, readStory, replaceStory } = setup(game);
  scheduler.update(chat);
  clock.tick(500);
  const [beforeReset] = clock.pending;
  scheduler.reset();
  assert.equal(clock.pending.size, 0);
  replaceStory(createInitialStoryState(game));
  scheduler.update(chat);
  beforeReset.callback();
  clock.tick(599);
  assert.equal(readStory().messages.length, 0);

  const [beforeStep] = clock.pending;
  const stepped = stepStory(game, readStory(), readStory().cursor);
  assert.equal(stepped.status, "applied");
  replaceStory(stepped.state);
  scheduler.update(chat);
  beforeStep.callback();
  clock.tick(999);
  assert.strictEqual(readStory(), stepped.state);
  clock.tick(1);
  assert.equal(readStory().status, "episode-completed");
  const finished = advanceEpisode(game, readStory(), readStory().cursor.episodeId);
  assert.equal(finished.status, "applied");
  replaceStory(finished.state);
  scheduler.update(chat);
  clock.tick(10_000);
  assert.strictEqual(readStory(), finished.state);
  assert.equal(clock.pending.size, 0);
});

test("rejects invalid timing options", async () => {
  const game = await loadGame();
  for (const defaultDelayMs of [-1, Infinity, NaN]) {
    assert.throws(() => setup(game, { defaultDelayMs }), RangeError);
  }
  const { scheduler, clock } = setup(game);
  for (const speed of [0, -1, Infinity, NaN]) {
    assert.throws(() => scheduler.update(chat, speed), RangeError);
  }
  assert.equal(clock.pending.size, 0);
});

test("message events share the incoming clock, cancel stale callbacks and never act as send", async () => {
  const game = await loadGame(commands => {
    const target = { chat_id: chat, sender_id: "mira", target_message_id: "park_invitation" };
    commands.splice(1, 0,
      { ...target, id: "like", type: "set_message_reaction", emoji: "❤️", delay_ms: 500, advance_minutes: 2 },
      { ...target, id: "remove", type: "delete_message" });
  });
  const { scheduler, clock, readStory } = setup(game, { defaultDelayMs: 200 });
  scheduler.update(chat, 2);
  clock.tick(300);
  const delivered = readStory();
  const [first] = clock.pending;
  assert.equal(first.due, 550);
  assert.equal(scheduler.send(delivered.cursor), false);
  clock.tick(100);
  scheduler.update(chat, 0.5, { autoReplies: true });
  const [second] = clock.pending;
  assert.notEqual(first, second);
  assert.equal(second.due, 550);
  scheduler.update("elsewhere");
  clock.tick(5000);
  first.callback();
  second.callback();
  assert.equal(readStory(), delivered);
  scheduler.update(chat, 0.5);
  const [resumed] = clock.pending;
  clock.tick(149);
  assert.equal(readStory(), delivered);
  clock.tick(1);
  const reacted = readStory();
  assert.equal(reacted.storyMinutes, delivered.storyMinutes + 2);
  assert.equal(reacted.messages[0].sentAtMinutes, delivered.messages[0].sentAtMinutes);
  assert.equal(scheduler.accelerate(delivered.cursor), false);
  resumed.callback();
  assert.equal(readStory(), reacted);
  const [remove] = clock.pending;
  assert.equal(remove.due, clock.now() + 400);
  assert.equal(scheduler.accelerate(reacted.cursor), true);
  assert.equal(scheduler.accelerate(reacted.cursor), false);
  remove.callback();
  assert.equal(readStory().messageEvents.deletions.length, 1);
  assert.equal(readStory().messages.length, 1);
  assert.equal(clock.pending.size, 0);
});

test("rejected event cancels its pending wait and cannot loop on refresh", async () => {
  const game = await loadGame(commands => commands.splice(1, 0, {
    id: "overflow", type: "delete_message", sender_id: "mira", chat_id: chat,
    target_message_id: "park_invitation", advance_minutes: Number.MAX_SAFE_INTEGER,
  }));
  const errors = [];
  const { scheduler, clock, readStory } = setup(game, { reportRejection: reason => errors.push(reason) });
  scheduler.update(chat);
  clock.tick(600);
  const state = readStory();
  const [pending] = clock.pending;
  assert.equal(scheduler.accelerate(state.cursor), false);
  pending.callback();
  scheduler.update(null);
  scheduler.update(chat);
  clock.tick(5000);
  assert.equal(readStory(), state);
  assert.deepEqual(errors, ["TIME_OVERFLOW"]);
  assert.equal(clock.pending.size, 0);
});


test("read replay waits 100ms per incoming and previously selected single reply, while unread timing remains unchanged", async () => {
  const game = await loadGame(commands => {
    commands[0].delay_ms = 600;
    commands[1] = { id: "answer", type: "choice", chat_id: chat, options: [{ id: "yes", message_id: "read_answer", text: "Да" }] };
    commands.push({ id: "follow", type: "message", message_id: "read_follow", chat_id: chat, sender_id: "mira", text: "Договорились", delay_ms: 5000 },
      { id: "new", type: "message", message_id: "unread", chat_id: chat, sender_id: "mira", text: "Новая реплика", delay_ms: 350 });
  });
  const reads = new Set(["park_invitation", "read_answer", "read_follow"]);
  const { clock, scheduler, readStory } = setup(game, { isMessageRead: id => reads.has(id) });
  scheduler.update(chat, 1, { autoReplies: false });
  clock.tick(200);
  scheduler.update(chat, 1, { autoReplies: false, accelerateRead: true });
  const [cancelled] = clock.pending;
  clock.tick(50);
  scheduler.update(chat, 1, { autoReplies: false, accelerateRead: false });
  cancelled.callback();
  clock.tick(399);
  assert.equal(readStory().messages.length, 0, "cancelling preserves the 400ms ordinary remainder");
  scheduler.update(chat, 1, { autoReplies: false, accelerateRead: true });
  for (const id of ["park_invitation", "read_answer", "read_follow"]) {
    const count = readStory().messages.length;
    clock.tick(99);
    assert.equal(readStory().messages.length, count);
    clock.tick(1);
    assert.equal(readStory().messages.length, count + 1);
    assert.equal(readStory().messages.at(-1).message_id, id);
  }
  clock.tick(349);
  assert.equal(readStory().messages.length, 3);
  clock.tick(1);
  assert.equal(readStory().messages.at(-1).message_id, "unread");
  assert.equal(clock.pending.size, 0);
});
