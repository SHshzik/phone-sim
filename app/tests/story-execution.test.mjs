import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createInitialStoryState, stepStory } from "../src/story-execution.ts";

const root = fileURLToPath(new URL("./fixtures/game-v1/", import.meta.url));
const introFile = "chapters/chapter_01/introduction.json";
const firstCursor = { episodeId: "introduction", commandId: "ask_about_meeting" };
const secondCursor = { episodeId: "introduction", commandId: "confirm_meeting" };
const firstMessage = {
  message_id: "park_invitation",
  chat_id: "park_chat",
  sender_id: "mira",
  text: "Встретимся у входа в парк?",
};
const secondMessage = {
  message_id: "park_confirmation",
  chat_id: "park_chat",
  sender_id: "player",
  text: "Да, буду у входа.",
};

async function readFixture(path) {
  return readFile(join(root, path), "utf8");
}

function loadGame(overrides = new Map()) {
  return loadValidatedGamePackage({
    readText: async (path) => overrides.has(path) ? JSON.stringify(overrides.get(path)) : readFixture(path),
  });
}

function freezeData(data) {
  if (data !== null && typeof data === "object") {
    Object.values(data).forEach(freezeData);
    Object.freeze(data);
  }
  return data;
}

function applyStep(game, state, cursor = state.cursor) {
  const result = stepStory(game, state, cursor);
  assert.equal(result.status, "applied");
  assert.notStrictEqual(result.state, state);
  return result.state;
}

function expectRejection(game, state, cursor, reason) {
  const result = stepStory(game, state, cursor);
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, reason);
  assert.strictEqual(result.state, state);
}

test("initializes the validated fixture on the first command with empty history", async () => {
  const game = await loadGame();
  assert.deepEqual(createInitialStoryState(game), {
    gameId: "sample_game",
    status: "ready",
    cursor: firstCursor,
    messages: [],
  });
});

test("applies exactly one message per step without mutating state or package", async () => {
  const game = freezeData(await loadGame());
  const originalGame = structuredClone(game);
  const initial = freezeData(createInitialStoryState(game));
  const first = freezeData(applyStep(game, initial));

  assert.deepEqual(initial.messages, []);
  assert.deepEqual(first, {
    gameId: initial.gameId,
    status: "ready",
    cursor: secondCursor,
    messages: [firstMessage],
  });
  const completed = applyStep(game, first);
  assert.deepEqual(completed, {
    gameId: initial.gameId,
    status: "episode-completed",
    cursor: { episodeId: "introduction", commandId: null },
    messages: [firstMessage, secondMessage],
  });
  assert.deepEqual(first.messages, [firstMessage]);
  assert.deepEqual(game, originalGame);
});

test("rejects stale requests, inconsistent cursors, and steps after completion", async () => {
  const game = await loadGame();
  const first = applyStep(game, createInitialStoryState(game));
  expectRejection(game, first, firstCursor, "STALE_CURSOR");
  expectRejection(game, first, { ...secondCursor, episodeId: "other" }, "STALE_CURSOR");
  expectRejection(game, first, { ...secondCursor, commandId: "missing" }, "STALE_CURSOR");
  expectRejection(game, { ...first, cursor: firstCursor }, firstCursor, "INVALID_CURSOR");
  expectRejection(game, { ...first, cursor: { ...secondCursor, episodeId: "other" } }, secondCursor, "INVALID_CURSOR");
  expectRejection(game, { ...first, gameId: "other_game" }, secondCursor, "WRONG_GAME");
  const completed = applyStep(game, first);
  expectRejection(game, completed, secondCursor, "EPISODE_COMPLETED");
});

test("resumes a JSON round-trip without replaying messages", async () => {
  const game = await loadGame();
  const first = applyStep(game, createInitialStoryState(game));
  const restored = JSON.parse(JSON.stringify(first));
  expectRejection(game, restored, firstCursor, "STALE_CURSOR");
  assert.deepEqual(applyStep(game, restored), applyStep(game, first));
  assert.deepEqual(restored.messages, [firstMessage]);
});

test("runs only the selected start episode and follows its array order across chats", async () => {
  const manifest = JSON.parse(await readFixture("game.json"));
  const chats = JSON.parse(await readFixture("chats.json"));
  const startFile = "chapters/start.json";
  const laterFile = "chapters/later.json";
  const startId = "selected_start";
  manifest.start_episode_id = startId;
  manifest.chapters.push({
    id: "chapter_02",
    episodes: [{ id: startId, file: startFile }, { id: "later", file: laterFile }],
  });
  chats.push({ id: "other_chat", title: "Вторая переписка", member_ids: ["player"] });
  const start = {
    id: startId,
    commands: [
      { id: "z_first", type: "message", ...firstMessage, message_id: "start_first", delay_ms: 60_000 },
      { id: "a_second", type: "message", ...secondMessage, message_id: "start_second", chat_id: "other_chat" },
    ],
  };
  const later = {
    id: "later",
    commands: [{ id: "a_second", type: "message", ...secondMessage, message_id: "later_message" }],
  };
  const game = await loadGame(new Map([
    ["game.json", manifest], ["chats.json", chats], [startFile, start], [laterFile, later],
  ]));
  const initial = createInitialStoryState(game);
  assert.deepEqual(initial.cursor, { episodeId: startId, commandId: "z_first" });
  const first = applyStep(game, initial);
  assert.deepEqual(first.cursor, { episodeId: startId, commandId: "a_second" });
  expectRejection(game, first, { episodeId: "later", commandId: "a_second" }, "STALE_CURSOR");
  const completed = applyStep(game, first);
  assert.equal(completed.status, "episode-completed");
  assert.deepEqual(completed.cursor, { episodeId: startId, commandId: null });
  assert.deepEqual(completed.messages, [
    { ...firstMessage, message_id: "start_first" },
    { ...secondMessage, message_id: "start_second", chat_id: "other_chat" },
  ]);
  expectRejection(game, completed, { episodeId: "later", commandId: "a_second" }, "EPISODE_COMPLETED");
});

test("treats an empty start episode as completed from initialization", async () => {
  const game = await loadGame(new Map([[introFile, { id: "introduction", commands: [] }]]));
  const state = createInitialStoryState(game);
  assert.deepEqual(state, {
    gameId: "sample_game",
    status: "episode-completed",
    cursor: { episodeId: "introduction", commandId: null },
    messages: [],
  });
  expectRejection(game, state, firstCursor, "EPISODE_COMPLETED");
});
