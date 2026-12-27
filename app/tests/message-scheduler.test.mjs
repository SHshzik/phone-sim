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
