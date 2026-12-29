import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { advanceEpisode, createInitialStoryState, stepStory } from "../src/story-execution.ts";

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

const firstSent = { ...firstMessage, sentAtMinutes: 540 };
const secondSent = { ...secondMessage, sentAtMinutes: 540 };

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

function applyAdvance(game, state) {
  const result = advanceEpisode(game, state, state.cursor.episodeId);
  assert.equal(result.status, "applied");
  assert.notStrictEqual(result.state, state);
  assert.strictEqual(result.state.messages, state.messages);
  assert.equal(result.state.gameId, state.gameId);
  assert.equal(result.state.storyMinutes, state.storyMinutes);
  return result.state;
}

function expectAdvanceRejection(game, state, episodeId, reason) {
  const result = advanceEpisode(game, state, episodeId);
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, reason);
  assert.strictEqual(result.state, state);
}

test("initializes the validated fixture on the first command with empty history", async () => {
  const game = await loadGame();
  assert.deepEqual(createInitialStoryState(game), {
    gameId: "sample_game",
    storyMinutes: 540,
    availableChatIds: ["park_chat"],
    status: "ready",
    cursor: firstCursor,
    messages: [],
    variables: {},
    messageEvents: { deletions: [], reactions: [] },
    contacts: { availableContactIds: [], revealedLinks: [] },
    social: { availableProfileIds: [], publications: [], subscribedProfileIds: [], viewedPostIds: [], likedPostIds: [], submittedComments: [], commentStories: [] },
    visitedEpisodeIds: ["introduction"],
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
    storyMinutes: 540,
    availableChatIds: ["park_chat"],
    status: "ready",
    cursor: secondCursor,
    messages: [firstSent],
    variables: {},
    messageEvents: { deletions: [], reactions: [] },
    contacts: { availableContactIds: [], revealedLinks: [] },
    social: { availableProfileIds: [], publications: [], subscribedProfileIds: [], viewedPostIds: [], likedPostIds: [], submittedComments: [], commentStories: [] },
    visitedEpisodeIds: ["introduction"],
  });
  const completed = applyStep(game, first);
  assert.deepEqual(completed, {
    gameId: initial.gameId,
    storyMinutes: 540,
    availableChatIds: ["park_chat"],
    status: "episode-completed",
    cursor: { episodeId: "introduction", commandId: null },
    messages: [firstSent, secondSent],
    variables: {},
    messageEvents: { deletions: [], reactions: [] },
    contacts: { availableContactIds: [], revealedLinks: [] },
    social: { availableProfileIds: [], publications: [], subscribedProfileIds: [], viewedPostIds: [], likedPostIds: [], submittedComments: [], commentStories: [] },
    visitedEpisodeIds: ["introduction"],
  });
  assert.deepEqual(first.messages, [firstSent]);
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
  assert.deepEqual(restored.messages, [firstSent]);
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
    { ...firstSent, message_id: "start_first" },
    { ...secondSent, message_id: "start_second", chat_id: "other_chat" },
  ]);
  expectRejection(game, completed, { episodeId: "later", commandId: "a_second" }, "EPISODE_COMPLETED");
  const next = applyAdvance(game, completed);
  expectRejection(game, next, secondCursor, "STALE_CURSOR");
  const end = applyAdvance(game, applyStep(game, next));
  assert.equal(end.status, "story-completed");
  assert.deepEqual(end.messages.map(({ message_id }) => message_id), ["start_first", "start_second", "later_message"]);
});

test("treats an empty start episode as completed from initialization", async () => {
  const game = await loadGame(new Map([[introFile, { id: "introduction", commands: [] }]]));
  const state = createInitialStoryState(game);
  assert.deepEqual(state, {
    gameId: "sample_game",
    storyMinutes: 540,
    availableChatIds: ["park_chat"],
    status: "episode-completed",
    cursor: { episodeId: "introduction", commandId: null },
    messages: [],
    variables: {},
    messageEvents: { deletions: [], reactions: [] },
    contacts: { availableContactIds: [], revealedLinks: [] },
    social: { availableProfileIds: [], publications: [], subscribedProfileIds: [], viewedPostIds: [], likedPostIds: [], submittedComments: [], commentStories: [] },
    visitedEpisodeIds: ["introduction"],
  });
  expectRejection(game, state, firstCursor, "EPISODE_COMPLETED");
  assert.equal(applyAdvance(game, state).status, "story-completed");
});

test("advances in manifest order across episodes and chapters without replaying messages", async () => {
  const manifest = JSON.parse(await readFixture("game.json"));
  const followUpFile = "chapters/follow_up.json";
  const emptyFile = "chapters/pause.json";
  const finaleFile = "chapters/finale.json";
  const finaleCursor = { episodeId: "finale", commandId: secondCursor.commandId };
  manifest.chapters[0].episodes.push({ id: "follow_up", file: followUpFile }, { id: "pause", file: emptyFile });
  manifest.chapters.push(
    { id: "empty_chapter", episodes: [] },
    { id: "chapter_02", episodes: [{ id: "finale", file: finaleFile }] },
    { id: "trailing_empty_chapter", episodes: [] },
  );
  const game = freezeData(await loadGame(new Map([
    ["game.json", manifest],
    [followUpFile, {
      id: "follow_up",
      commands: [{ id: firstCursor.commandId, type: "message", ...firstMessage, message_id: "follow_up_message" }],
    }],
    [emptyFile, { id: "pause", commands: [] }],
    [finaleFile, {
      id: "finale",
      commands: [{ id: finaleCursor.commandId, type: "message", ...secondMessage, message_id: "final_message" }],
    }],
  ])));
  const initial = freezeData(createInitialStoryState(game));
  expectAdvanceRejection(game, initial, "introduction", "EPISODE_NOT_COMPLETED");

  const introDone = freezeData(JSON.parse(JSON.stringify(applyStep(game, applyStep(game, initial)))));
  expectAdvanceRejection(game, { ...introDone, gameId: "other_game" }, "introduction", "WRONG_GAME");
  expectAdvanceRejection(game, { ...introDone, messages: [firstSent] }, "introduction", "INVALID_CURSOR");
  expectAdvanceRejection(game, { ...introDone, status: "story-completed" }, "introduction", "INVALID_CURSOR");
  expectAdvanceRejection(game, introDone, "follow_up", "STALE_EPISODE");
  const followUp = freezeData(JSON.parse(JSON.stringify(applyAdvance(game, introDone))));
  assert.deepEqual(followUp.cursor, { episodeId: "follow_up", commandId: firstCursor.commandId });
  expectRejection(game, followUp, firstCursor, "STALE_CURSOR");
  expectAdvanceRejection(game, followUp, "introduction", "STALE_EPISODE");

  const followUpDone = freezeData(applyStep(game, followUp));
  const pause = freezeData(applyAdvance(game, followUpDone));
  assert.equal(pause.status, "episode-completed");
  assert.deepEqual(pause.cursor, { episodeId: "pause", commandId: null });
  expectAdvanceRejection(game, pause, "follow_up", "STALE_EPISODE");
  expectRejection(game, pause, finaleCursor, "EPISODE_COMPLETED");

  const finale = freezeData(applyAdvance(game, pause));
  assert.deepEqual(finale.cursor, finaleCursor);
  const finaleDone = freezeData(applyStep(game, finale));
  assert.equal(finaleDone.status, "episode-completed");
  const end = freezeData(applyAdvance(game, finaleDone));
  assert.equal(end.status, "story-completed");
  assert.deepEqual(end.cursor, { episodeId: "finale", commandId: null });
  assert.deepEqual(end.messages, [
    firstSent, secondSent,
    { ...firstSent, message_id: "follow_up_message" },
    { ...secondSent, message_id: "final_message" },
  ]);
  expectRejection(game, end, finaleCursor, "STORY_COMPLETED");
  expectAdvanceRejection(game, end, "finale", "STORY_COMPLETED");
});
