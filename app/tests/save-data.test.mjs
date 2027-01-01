import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import {
  createCurrentSave, createProfileSave, createSlotSave, parseSave, restoreSavedSession, SaveDataError, serializeSave,
} from "../src/save-data.ts";
import { advanceEpisode, createInitialStoryState, selectChoice, stepStory } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1-media/", import.meta.url);
const savedAt = "2026-12-27T15:00:00.123Z";
const settings = { speed: 2, autoReplies: true, blur: false, showChoiceConsequences: false };

function loadGame({ id = "media_fixture", greeting = "Привет!", finalText = "До встречи!", nextId = "show_park" } = {}) {
  return loadValidatedGamePackage({
    async readText(path) {
      if (path === "second.json") {
        return JSON.stringify({
          id: "second",
          commands: [
            { id: "wait", type: "advance_time", minutes: 12 },
            {
              id: "gif", type: "message", message_id: "gif", chat_id: "aux", sender_id: "mira",
              media_id: "fountain", text: finalText,
            },
          ],
        });
      }
      const data = JSON.parse(await readFile(new URL(path, fixture), "utf8"));
      if (path === "game.json") {
        data.id = id;
        data.initial_chat_ids = ["park_chat"];
        data.chapters.push({ id: "chapter_two", episodes: [{ id: "second", file: "second.json" }] });
      } else if (path === "chats.json") {
        data.push({ id: "aux", title: "Второй чат", member_ids: ["player", "mira"] });
      } else if (path === "attachments.json") {
        data.commands[0].text = greeting;
        data.commands[1].id = nextId;
        data.commands.splice(2, 2, {
          id: "choose", type: "choice", chat_id: "park_chat", advance_minutes: 3,
          options: [
            { id: "yes", message_id: "yes", text: "Да." },
            { id: "later", message_id: "later", text: "Позже." },
          ],
        }, { id: "unlock", type: "unlock_chat", chat_id: "aux" });
      }
      return JSON.stringify(data);
    },
  });
}

function applied(result) {
  assert.equal(result.status, "applied");
  return result.state;
}

function checkpoints(game) {
  const step = (state) => applied(stepStory(game, state, state.cursor));
  const advance = (state) => applied(advanceEpisode(game, state, state.cursor.episodeId));
  const start = createInitialStoryState(game);
  const waiting = step(start);
  const choice = step(waiting);
  const picked = applied(selectChoice(game, choice, choice.cursor, "later"));
  const boundary = step(picked);
  const next = advance(boundary);
  const beforeGif = step(next);
  const end = advance(step(beforeGif));
  return { start, waiting, choice, picked, boundary, next, beforeGif, end };
}

const roundTrip = (game, record) => parseSave(game, record.kind, serializeSave(game, record));
const ids = (story) => story.messages.map(({ message_id }) => message_id);

function playbackSession(game, { story, profile }) {
  const timers = new Map();
  const playback = createPhonePlayback(game, {
    initialCollection: profile.collection,
    readStory: () => story,
    commitStory: (next) => { story = next; },
    media: { resolve: () => undefined },
    now: () => 0,
    schedule(delay, callback) {
      timers.set(callback, delay);
      return () => timers.delete(callback);
    },
  });
  return {
    story: () => story, playback, timers,
    open: (chatId) => playback.update({ screen: "chat", chatId }, profile.settings.speed, profile.settings.autoReplies),
  };
}

test("round-trips story checkpoints and restores playback without repeating delivered messages", async () => {
  const game = await loadGame();
  const states = checkpoints(game);
  const profile = roundTrip(game, createProfileSave(game, undefined, settings));
  for (const story of Object.values(states)) {
    const current = createCurrentSave(game, story, savedAt);
    const slot = createSlotSave(game, "slot-1", story, savedAt);
    assert.deepEqual(roundTrip(game, current), current);
    assert.deepEqual(roundTrip(game, slot), slot);
    assert.doesNotMatch(serializeSave(game, current), /profile|collection|settings|remainingMs|startedAt|\/media\/|mimeType/);
  }
  assert.deepEqual(createProfileSave(game).settings, { speed: 1, autoReplies: false, blur: true, showChoiceConsequences: false });
  const restore = (story) => playbackSession(game,
    restoreSavedSession(game, profile, roundTrip(game, createCurrentSave(game, story, savedAt))));

  const waiting = restore(states.waiting);
  assert.deepEqual(ids(waiting.story()), ["greeting"]);
  assert.deepEqual(waiting.playback.getCollection().openedMediaIds, []);
  assert.equal(waiting.timers.size, 0);
  waiting.open("park_chat");
  assert.deepEqual([...waiting.timers.values()], [300]);
  assert.equal(waiting.playback.accelerate(states.start.cursor), false);
  assert.equal(waiting.playback.accelerate(states.waiting.cursor), true);
  assert.deepEqual(waiting.story(), states.choice);
  assert.equal(waiting.story().messages.at(-1).sentAtMinutes, 545);

  const choice = restore(states.choice);
  choice.open("park_chat");
  assert.equal(choice.timers.size, 0);
  assert.deepEqual(choice.playback.getView().choice.options.map(({ id }) => id), ["yes", "later"]);
  assert.equal(choice.playback.selectChoice(states.choice.cursor, "later"), true);
  assert.equal(choice.playback.selectChoice(states.choice.cursor, "later"), false);
  assert.deepEqual(choice.story(), states.picked);

  const beforeGif = restore(states.beforeGif);
  assert.deepEqual(beforeGif.story().availableChatIds, ["park_chat", "aux"]);
  assert.deepEqual(beforeGif.playback.getCollection().openedMediaIds, ["park_chat"]);
  beforeGif.open("aux");
  assert.equal(beforeGif.playback.accelerate(states.beforeGif.cursor), true);
  assert.deepEqual(ids(beforeGif.story()), ["greeting", "park_photo", "later", "gif"]);
  assert.equal(beforeGif.story().messages.at(-1).sentAtMinutes, 560);
  assert.equal(beforeGif.story().status, "episode-completed");

  const end = restore(states.end);
  end.open("aux");
  assert.equal(end.timers.size, 0);
  assert.equal(end.playback.accelerate(states.beforeGif.cursor), false);
  assert.deepEqual(end.story(), states.end);
});

test("older slots and a new start keep the later collection and settings without changing other saves", async () => {
  const game = await loadGame();
  const { start, waiting, choice, end } = checkpoints(game);
  const older = createSlotSave(game, "slot-1", waiting, savedAt);
  const sibling = createSlotSave(game, "slot-2", choice, savedAt);
  const current = createCurrentSave(game, end, savedAt);
  const entries = [older, sibling, current];
  const before = entries.map((entry) => serializeSave(game, entry));
  const later = restoreSavedSession(game, createProfileSave(game, undefined, settings), current).profile;
  assert.deepEqual(later.collection.openedMediaIds, ["park_chat", "fountain"]);
  const profile = roundTrip(game, later);

  const early = restoreSavedSession(game, profile, roundTrip(game, older));
  assert.deepEqual(early.story, waiting);
  assert.deepEqual(early.profile, profile);
  assert.deepEqual(playbackSession(game, early).playback.getCollection(), profile.collection);
  assert.deepEqual(restoreSavedSession(game, early.profile, current).profile, profile);
  assert.deepEqual(restoreSavedSession(game, profile), { story: start, profile });
  assert.deepEqual(entries.map((entry) => serializeSave(game, entry)), before);

  const other = await loadGame({ id: "other_game" });
  assert.throws(() => restoreSavedSession(other, profile), { code: "WRONG_GAME", field: "game_id" });
  assert.throws(() => restoreSavedSession(other, createProfileSave(other), older), { code: "WRONG_GAME", field: "game_id" });
  assert.deepEqual(createProfileSave(other).collection.openedMediaIds, []);
});

test("reports invalid records independently and validates against the current package", async () => {
  const game = await loadGame();
  const current = createCurrentSave(game, checkpoints(game).beforeGif, savedAt);
  const profile = createProfileSave(game);
  const slot = createSlotSave(game, "slot-2", current.story, savedAt);
  function rejects(kind, value, code, field) {
    assert.throws(() => parseSave(game, kind, JSON.stringify(value)), { name: "SaveDataError", code, field });
  }
  assert.throws(() => parseSave(game, "slot", "{"), (error) =>
    error instanceof SaveDataError && error.code === "INVALID_JSON");
  rejects("current", null, "INVALID_FIELD", "$");
  rejects("current", { ...current, save_version: undefined }, "INVALID_FIELD", "save_version");
  rejects("current", { ...current, save_version: 2 }, "UNSUPPORTED_VERSION", "save_version");
  rejects("slot", current, "WRONG_KIND", "kind");
  rejects("current", { ...current, game_id: "other_game" }, "WRONG_GAME", "game_id");
  rejects("current", { ...current, profile }, "INVALID_FIELD", "$");
  for (const bad of [null, "", "../slot", "slot/1", "slot\n", "a".repeat(65)]) {
    rejects("slot", { ...slot, slot_id: bad }, "INVALID_FIELD", "slot_id");
  }
  for (const bad of [1, "2026-02-30T15:00:00Z", "2026-12-27T15:00:00+00:00", savedAt + "\n"]) {
    rejects("current", { ...current, saved_at: bad }, "INVALID_FIELD", "saved_at");
  }
  assert.equal(createCurrentSave(game, current.story, "2024-02-29T00:00:00Z").saved_at, "2024-02-29T00:00:00Z");
  for (const [field, value] of Object.entries({ speed: 3, autoReplies: 1, blur: "true" })) {
    rejects("profile", { ...profile, settings: { ...settings, [field]: value } }, "INVALID_FIELD", `settings.${field}`);
  }
  rejects("profile", { ...profile, settings: { speed: 1 } }, "INVALID_FIELD", "settings");
  const { readMessageIds: _, ...legacyProfile } = profile;
  assert.deepEqual(parseSave(game, "profile", JSON.stringify(legacyProfile)).readMessageIds, []);
  assert.deepEqual(roundTrip(game, createProfileSave(game, undefined, undefined, ["greeting", "later"])).readMessageIds,
    ["greeting", "later"]);
  for (const readMessageIds of [null, {}, "greeting", [42], [""], ["unknown"], ["greeting", "greeting"]]) {
    rejects("profile", { ...profile, readMessageIds }, "INVALID_FIELD", "readMessageIds");
  }
  rejects("current", { ...current, readMessageIds: ["greeting"] }, "INVALID_FIELD", "$");
  for (const bad of [null, { gameId: "other", openedMediaIds: [] },
    ...[["unknown"], ["clouds"], ["park_chat", "park_chat"]].map((openedMediaIds) => ({ ...profile.collection, openedMediaIds })),
  ]) {
    rejects("profile", { ...profile, collection: bad }, "INVALID_FIELD", "collection");
  }

  for (const mutate of [
    (s) => { s.status = "story-completed"; },
    (s) => { s.cursor.commandId = "unknown"; },
    (s) => { s.cursor.episodeId = "attachments"; },
    (s) => { s.messages.reverse(); },
    (s) => { s.messages[1].media_id = "bench"; },
    (s) => { s.messages[1].sentAtMinutes++; },
    (s) => { s.messages[1].url = "/local"; },
    (s) => { s.messages[2].message_id = "yes"; },
    (s) => { s.storyMinutes++; },
    (s) => { s.availableChatIds.pop(); },
  ]) {
    const story = structuredClone(current.story);
    mutate(story);
    rejects("slot", { ...slot, story }, "INCOMPATIBLE_STORY", "story");
  }
  rejects("slot", { ...slot, story: { ...slot.story, remainingMs: 42 } }, "INVALID_FIELD", "story");
  rejects("slot", { ...slot, story: { ...slot.story, gameId: "other_game" } }, "WRONG_GAME", "story.gameId");

  assert.deepEqual(roundTrip(game, profile), profile);
  assert.deepEqual(roundTrip(game, current), current);
  assert.deepEqual(roundTrip(game, slot), slot);

  const changedFuture = await loadGame({ finalText: "Увидимся завтра!" });
  const changedPast = await loadGame({ greeting: "Добрый вечер." });
  const changedCursor = await loadGame({ nextId: "park_photo_next" });
  const json = serializeSave(game, current);
  assert.deepEqual(parseSave(changedFuture, "current", json), current);
  assert.throws(() => parseSave(changedPast, "current", json), { code: "INCOMPATIBLE_STORY", field: "story" });
  const waiting = createCurrentSave(game, checkpoints(game).waiting, savedAt);
  assert.throws(() => parseSave(changedCursor, "current", serializeSave(game, waiting)), { code: "INCOMPATIBLE_STORY" });
});


test("theme is optional for existing profiles and validated when specified", async () => {
  const game = await loadGame();
  assert.equal(roundTrip(game, createProfileSave(game)).settings.theme, undefined);
  for (const theme of ["light", "dark", "compact"]) {
    assert.deepEqual(roundTrip(game, createProfileSave(game, undefined, { ...settings, theme })).settings, { ...settings, theme });
  }
  const profile = createProfileSave(game);
  for (const theme of ["system", "Dark", 1, null]) assert.throws(() => parseSave(game, "profile", JSON.stringify({ ...profile, settings: { ...profile.settings, theme } })), error => error.field === "settings.theme");
});


test("font size is an independent optional validated profile setting", async () => {
  const game = await loadGame();
  assert.equal(roundTrip(game, createProfileSave(game)).settings.fontSize, undefined);
  for (const theme of ["light", "dark", "compact"]) for (const fontSize of ["standard", "large"]) {
    assert.deepEqual(roundTrip(game, createProfileSave(game, undefined, { ...settings, theme, fontSize })).settings, { ...settings, theme, fontSize });
  }
  const profile = createProfileSave(game);
  for (const fontSize of ["huge", 120, null]) assert.throws(() => parseSave(game, "profile", JSON.stringify({ ...profile, settings: { ...profile.settings, fontSize } })), error => error.field === "settings.fontSize");
});
