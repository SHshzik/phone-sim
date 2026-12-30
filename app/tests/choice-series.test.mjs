import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { findChoiceSeries, getChoiceSeriesContinuation } from "../src/choice-series.ts";
import { loadValidatedGamePackage, validateGamePackage } from "../src/game-package-validation.ts";
import { createMessageScheduler } from "../src/message-scheduler.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
import { createCurrentSave, parseSave, serializeSave } from "../src/save-data.ts";
import { createInitialStoryState, selectChoice, stepStory } from "../src/story-execution.ts";

const root = new URL("./fixtures/game-v1-variables/", import.meta.url);
const choice = (id, advance_minutes = 0, chat_id = "park_chat", option = {}) => ({
  id, type: "choice", chat_id, advance_minutes,
  options: [{ id: "yes", message_id: id + "_message", text: id, ...option }],
});

async function load(commands, { startTime = "23:45", following = [] } = {}) {
  return loadValidatedGamePackage({
    async readText(path) {
      if (path === "episode.json") return JSON.stringify({ id: "variables", commands });
      if (path === "next.json") return JSON.stringify({ id: "next", commands: following });
      const file = JSON.parse(await readFile(new URL(path, root), "utf8"));
      if (path === "game.json") {
        file.start_time = startTime;
        if (following.length) file.chapters.push({ id: "next_chapter", episodes: [{ id: "next", file: "next.json" }] });
      } else if (path === "chats.json") {
        file.push({ ...file[0], id: "other_chat" });
      }
      return JSON.stringify(file);
    },
  });
}

test("groups adjacent singleton choices in order and preserves all package data", async () => {
  const multiple = choice("multiple");
  multiple.options.push({ id: "no", message_id: "no_message", text: "Нет" });
  const game = await load([
    choice("first"), choice("second", 14), choice("third"),
    { id: "incoming", type: "message", message_id: "incoming", chat_id: "park_chat", sender_id: "mira", text: "Ответ" },
    choice("before_pause"), { id: "pause", type: "advance_time", minutes: 1 },
    choice("after_pause"), choice("next_after_pause"), choice("after_fifteen", 15), choice("after_fifteen_followup"),
    choice("hint", 0, "park_chat", { consequence_hint: "Отдельное решение" }),
    choice("before_multiple"), multiple, choice("main_chat"),
    choice("other_first", 0, "other_chat"), choice("other_second", 0, "other_chat"),
    choice("chapter_end"),
  ], { following: [choice("new_chapter"), choice("new_chapter_followup")] });
  const before = structuredClone(game);
  const series = findChoiceSeries(game);
  assert.deepEqual(series.map(({ episodeId, chatId, commands }) =>
    [episodeId, chatId, commands.map(({ id }) => id)]), [
    ["variables", "park_chat", ["first", "second", "third"]],
    ["variables", "park_chat", ["after_pause", "next_after_pause"]],
    ["variables", "park_chat", ["after_fifteen", "after_fifteen_followup"]],
    ["variables", "other_chat", ["other_first", "other_second"]],
    ["next", "park_chat", ["new_chapter", "new_chapter_followup"]],
  ]);
  assert.equal(series[0].commands[1], game.chapters[0].episodes[0].commands[1]);
  assert.deepEqual(findChoiceSeries(game), series);
  assert.deepEqual(game, before);
  assert.deepEqual(validateGamePackage(game), []);
  assert.deepEqual(findChoiceSeries(await load([choice("only")])), []);
});

test("checks midnight against saved timestamps and preserves per-choice effects and references", async () => {
  const commands = [
    choice("first", 0, "park_chat", { effects: [{ op: "set", variable_id: "trust", value: 3 }] }),
    choice("second", 14, "park_chat", { effects: [{ op: "add", variable_id: "trust", value: 4 }] }),
    choice("third", 1),
    { id: "react", type: "set_message_reaction", target_message_id: "second_message", chat_id: "park_chat",
      sender_id: "mira", emoji: "👍" },
  ];
  for (const [startTime, continues] of [["23:45", false], ["23:44", true]]) {
    const game = await load(commands, { startTime });
    const [series] = findChoiceSeries(game);
    let story = createInitialStoryState(game);
    assert.equal(getChoiceSeriesContinuation(series, story), undefined);
    const send = () => {
      const sent = selectChoice(game, story, story.cursor, "yes");
      assert.equal(sent.status, "applied");
      story = sent.state;
    };
    const reload = () => {
      const current = createCurrentSave(game, story, "2026-12-30T00:00:00Z");
      story = parseSave(game, "current", serializeSave(game, current)).story;
    };

    send();
    assert.equal(story.variables.trust, 3);
    reload();
    assert.equal(getChoiceSeriesContinuation(series, story)?.id, "second");
    send();
    reload();
    assert.equal(story.variables.trust, 7);
    assert.equal(story.messages[1].sentAtMinutes - story.messages[0].sentAtMinutes, 14);
    assert.equal(getChoiceSeriesContinuation(series, story)?.id, continues ? "third" : undefined);
    send();
    assert.deepEqual(story.messages.map(({ message_id }) => message_id), ["first_message", "second_message", "third_message"]);
    assert.equal(story.messages[2].sentAtMinutes - story.messages[1].sentAtMinutes, 1);
    assert.equal(stepStory(game, story, story.cursor).status, "applied");
  }
});

function clock() {
  const pending = new Set();
  return {
    pending,
    now: () => 0,
    schedule(_, callback) {
      const fire = () => { pending.delete(fire); callback(); };
      pending.add(fire);
      return () => pending.delete(fire);
    },
    tick() {
      assert.equal(pending.size, 1);
      const [fire] = pending;
      fire();
      fire();
    },
  };
}

for (const length of [2, 3, 4]) {
  for (const autoReplies of [false, true]) {
    test(`sends ${length} replies on separate ticks with autoReplies=${autoReplies}`, async () => {
      const multiple = choice("multiple");
      multiple.options.push({ id: "no", message_id: "no_message", text: "Нет" });
      const game = await load([...Array.from({ length }, (_, i) =>
        choice(`reply_${i}`, 2, "park_chat", { effects: [{ op: "add", variable_id: "trust", value: 1 }] })),
        multiple]);
      let story = createInitialStoryState(game);
      const initial = story;
      const timer = clock();
      const scheduler = createMessageScheduler(game, {
        ...timer, readStory: () => story, commitStory: next => { story = next; },
      });
      scheduler.update("park_chat", 1, { autoReplies });
      if (autoReplies) timer.tick();
      else {
        assert.equal(timer.pending.size, 0);
        assert.equal(scheduler.selectChoice(initial.cursor, "yes"), true);
      }
      for (let i = 0; i < length; i++) {
        assert.equal(story.messages.length, i + 1);
        assert.equal(story.messages[i].message_id, `reply_${i}_message`);
        assert.equal(story.messages[i].sentAtMinutes, initial.storyMinutes + (i + 1) * 2);
        assert.equal(story.variables.trust, initial.variables.trust + i + 1);
        assert.equal(scheduler.selectChoice(initial.cursor, "yes"), false);
        if (i + 1 < length) timer.tick();
      }
      assert.equal(story.cursor.commandId, "multiple");
      assert.equal(timer.pending.size, 0);
      assert.equal(scheduler.accelerate(story.cursor), false);
      assert.equal(scheduler.selectChoice(story.cursor, "no"), true);
    });
  }
}

test("pauses and restores series from slots and autosave with stale callbacks disabled", async () => {
  const game = await load([
    choice("first"), choice("second", 14), choice("midnight", 1), choice("after_midnight"),
    choice("after_pause", 15),
    choice("with_hint", 0, "park_chat", { consequence_hint: "Отдельное решение" }),
  ]);
  const timer = clock();
  const records = new Map();
  const repository = createSaveRepository({
    async read(address) { return records.get(address.slotId ?? address.kind) ?? null; },
    async write(address, contents) { records.set(address.slotId ?? address.kind, contents); },
    async listSlots() { return []; },
  });
  async function open() {
    const result = await openPersistentSession(game, { ...timer, repository, savedAt: () => "2026-12-30T00:00:00Z" });
    assert.equal(result.status, "ready");
    return result.session;
  }
  const chat = { screen: "chat", chatId: "park_chat" };
  const play = await open();
  play.activate(chat);
  await play.saveSlot("before");
  const firstCursor = play.getStory().cursor;
  const firstToken = play.getView().chatContextToken;
  assert.equal(play.selectChoice(firstCursor, "yes", firstToken), true);
  await play.saveSlot("within");
  for (const context of [{ screen: "home" }, { screen: "settings" }, { screen: "blocked" },
    { screen: "chat", chatId: "other_chat" }]) {
    const [stale] = timer.pending;
    assert.equal(play.activate(context), true);
    stale();
    assert.equal(play.getStory().messages.length, 1);
    assert.equal(play.isMessageRead("second_message"), false);
    assert.equal(timer.pending.size, 0);
    play.activate(chat);
    stale();
    assert.equal(play.getStory().messages.length, 1);
    assert.equal(play.getView().choiceSeriesContinuation, true);
  }
  play.setSettings({ ...play.getSettings(), autoReplies: true });
  play.setSettings({ ...play.getSettings(), autoReplies: false });
  const [obsolete] = timer.pending;
  await play.loadSlot("before");
  play.activate(chat);
  obsolete();
  assert.equal(timer.pending.size, 0);
  assert.equal(play.selectChoice(firstCursor, "yes", firstToken), false);
  assert.equal(play.getStory().messages.length, 0);

  await play.loadSlot("within");
  await play.flush();
  const resumed = await open();
  assert.equal(resumed.isMessageRead("first_message"), true);
  assert.equal(resumed.isMessageRead("second_message"), false);
  resumed.activate(chat);
  timer.tick();
  assert.equal(resumed.getStory().cursor.commandId, "midnight");
  assert.equal(timer.pending.size, 0);
  assert.equal(resumed.selectChoice(resumed.getStory().cursor, "yes"), true);
  timer.tick();
  await resumed.saveSlot("after");
  await resumed.loadSlot("after");
  resumed.activate(chat);
  assert.equal(resumed.getStory().cursor.commandId, "after_pause");
  assert.equal(timer.pending.size, 0);
  assert.deepEqual(resumed.getStory().messages.map(m => m.sentAtMinutes), [1425, 1439, 1440, 1440]);
  assert.equal(resumed.selectChoice(resumed.getStory().cursor, "yes"), true);
  assert.equal(resumed.getStory().cursor.commandId, "with_hint");
  assert.equal(timer.pending.size, 0);
  await resumed.flush();
  assert.deepEqual(parseSave(game, "profile", records.get("profile")).readMessageIds, [
    "first_message", "second_message", "midnight_message", "after_midnight_message", "after_pause_message",
  ]);
  assert.equal(resumed.isMessageRead("with_hint_message"), false);
});

test("reports rejection of a continuation and leaves it stopped", async () => {
  const game = await load([
    choice("first", 0, "park_chat", { effects: [{ op: "set", variable_id: "trust", value: Number.MAX_SAFE_INTEGER }] }),
    choice("overflow", 0, "park_chat", { effects: [{ op: "add", variable_id: "trust", value: 1 }] }),
  ]);
  let story = createInitialStoryState(game);
  const timer = clock();
  const rejections = [];
  const scheduler = createMessageScheduler(game, {
    ...timer, readStory: () => story, commitStory: next => { story = next; },
    reportRejection: reason => rejections.push(reason),
  });
  scheduler.update("park_chat");
  assert.equal(scheduler.selectChoice(story.cursor, "yes"), true);
  const before = story;
  timer.tick();
  scheduler.update(null);
  scheduler.update("park_chat", 1, { autoReplies: true });
  assert.equal(timer.pending.size, 0);
  assert.equal(story, before);
  assert.deepEqual(rejections, ["VARIABLE_OVERFLOW"]);
});
