import assert from "node:assert/strict";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createInitialStoryState } from "../src/story-execution.ts";

const chat = (chatId) => ({ screen: "chat", chatId });
const messenger = { screen: "messenger" };
const home = { screen: "home" };
const settings = { screen: "settings" };
const blocked = { screen: "blocked" };
const roundTrip = (state) => JSON.parse(JSON.stringify(state));

const unlock = (chat_id) => ({ type: "unlock_chat", chat_id, id: `open_${chat_id}` });
const message = (id, chat_id, sender_id, advance_minutes) => ({
  id, type: "message", chat_id, sender_id, advance_minutes, message_id: id, delay_ms: 100, text: id,
});
const choice = (chat_id, ...ids) => ({
  id: `choice_${chat_id}`, type: "choice", chat_id, advance_minutes: 2,
  options: ids.map((id) => ({ id, message_id: id, text: id })),
});

function loadFixture(edit = () => {}) {
  const chapters = [
    [
      { id: "empty_start", commands: [] },
      { id: "first", commands: [
        unlock("a"), unlock("group"), { id: "midnight", type: "advance_time", minutes: 5 },
        message("first_a", "a", "mira", 1), unlock("b"), message("first_b", "b", "lee", 3), choice("b", "yes"),
      ] },
    ],
    [],
    [
      { id: "empty_middle", commands: [] },
      { id: "last", commands: [
        choice("group", "north", "south"), { id: "later", type: "advance_time", minutes: 10 },
        message("return_a", "a", "player", 2),
      ] },
    ],
  ];
  const files = {
    "game.json": {
      format_version: 1, id: "routing", title: "Встреча", player_character_id: "player",
      start_episode_id: "empty_start", start_time: "23:58", initial_chat_ids: [],
      files: { characters: "characters.json", chats: "chats.json" },
      chapters: chapters.map((episodes, index) => ({
        id: `chapter_${index}`, episodes: episodes.map(({ id }) => ({ id, file: `${id}.json` })),
      })),
    },
    "characters.json": [
      { id: "player", display_name: "Игрок" }, { id: "mira", display_name: "Мира" },
      { id: "lee", display_name: "Ли" },
    ],
    "chats.json": [
      { id: "a", title: "Мира", member_ids: ["mira", "player"] },
      { id: "b", title: "Ли", member_ids: ["lee", "player"] },
      { id: "group", title: "Встреча", member_ids: ["mira", "lee", "player"] },
    ],
  };
  for (const episodes of chapters) {
    for (const episode of episodes) files[`${episode.id}.json`] = episode;
  }
  edit(files);
  return loadValidatedGamePackage({ async readText(path) { return JSON.stringify(files[path]); } });
}

function runWithClock(game) {
  let state = createInitialStoryState(game);
  let now = 0;
  let commits = 0;
  const timers = new Map();
  const playback = createPhonePlayback(game, {
    now: () => now,
    schedule(delay, callback) {
      assert.equal(timers.size, 0, "only one active timer");
      timers.set(callback, now + delay);
      return () => timers.delete(callback);
    },
    readStory: () => state,
    commitStory(next) { state = next; commits++; },
  });
  return {
    playback,
    navigate(context, speed = 1, auto = true) { return playback.update(context, speed, auto); },
    state: () => state,
    restore() { state = roundTrip(state); },
    wait(ms) { now += ms; },
    timer(remaining) {
      assert.equal(timers.size, 1);
      const [[callback, due]] = timers;
      assert.equal(due - now, remaining);
      return callback;
    },
    tick() {
      const callback = this.timer(0);
      timers.delete(callback);
      const previous = commits;
      callback();
      assert.equal(commits, previous + 1);
      return callback;
    },
    assertPaused() { assert.equal(timers.size, 0); },
  };
}

function expectRoute(playback, id, waitingForChat) {
  const { route } = playback.getView();
  assert.equal(route.status, "chat");
  assert.equal(route.chat.id, id);
  assert.equal(route.waitingForChat, waitingForChat);
}

test("bootstraps in the messenger and routes A → B → group → A through one cursor", async () => {
  const run = runWithClock(await loadFixture());
  const { playback, navigate, state } = run;
  assert.deepEqual(playback.getView().availableChats, []);
  assert.equal(navigate(chat("a")), false);
  for (const context of [home, settings, blocked]) {
    assert.equal(navigate(context), true);
    run.assertPaused();
  }

  navigate(messenger);
  const oldBootstrap = run.timer(0);
  navigate(settings);
  oldBootstrap();
  run.assertPaused();
  assert.equal(state().cursor.episodeId, "empty_start");
  navigate(messenger);
  run.tick(); // End of empty start episode.
  run.tick(); // Open A.
  assert.deepEqual(playback.getView().availableChats.map(({ id }) => id), ["a"]);
  const oldGroupUnlock = run.timer(0);
  navigate(chat("a"));
  oldGroupUnlock();
  run.assertPaused();
  assert.deepEqual(playback.getView().availableChats.map(({ id }) => id), ["a"]);
  navigate(messenger);
  run.tick(); // Open group.
  run.tick(); // Cross midnight.
  expectRoute(playback, "a", true);
  assert.equal(state().storyMinutes, 1443);
  assert.deepEqual(state().messages, []);
  assert.equal(playback.accelerate(state().cursor), false);
  run.assertPaused();

  const beforeFirst = state();
  navigate(chat("a"));
  assert.equal(state(), beforeFirst);
  run.timer(100);
  assert.equal(playback.accelerate(state().cursor), true);
  assert.equal(state().storyMinutes, 1444);
  const oldUnlock = run.timer(0);
  for (const context of [chat("group"), messenger, settings, blocked, home]) {
    navigate(context);
    oldUnlock();
    run.assertPaused();
    expectRoute(playback, "a", true);
  }
  assert.equal(navigate(chat("b")), false);
  assert.deepEqual(playback.getChatHistory("b"), []);
  assert.equal(playback.getView().route.chat.id, "a");
  run.restore();
  navigate(chat("a"));
  run.tick(); // Open B from A.
  expectRoute(playback, "b", true);
  assert.equal(state().storyMinutes, 1444);
  assert.deepEqual(playback.getView().availableChats.map(({ id }) => id), ["a", "group", "b"]);
  for (const context of [chat("a"), messenger, chat("group")]) {
    navigate(context);
    assert.equal(playback.accelerate(state().cursor), false);
    assert.equal(playback.getView().choice, undefined);
    run.assertPaused();
  }

  navigate(chat("b"));
  expectRoute(playback, "b", false);
  const oldMessage = run.timer(100);
  run.wait(40);
  navigate(chat("a"));
  run.wait(1000);
  oldMessage();
  run.assertPaused();
  assert.equal(state().storyMinutes, 1444);
  assert.deepEqual(playback.getChatHistory("b"), []);
  navigate(chat("b"), 2);
  assert.equal(navigate(chat("unknown"), 1, false), false);
  assert.deepEqual(playback.getView().context, chat("b"));
  run.timer(60);
  run.wait(60);
  run.tick();
  assert.equal(state().storyMinutes, 1447);
  const replyCursor = state().cursor;
  const oldAutoReply = run.timer(0);
  assert.equal(playback.getView().choice.options[0].id, "yes");
  for (const context of [chat("a"), messenger, chat("group")]) {
    navigate(context);
    oldAutoReply();
    run.assertPaused();
    assert.equal(playback.getView().choice, undefined);
    assert.equal(playback.selectChoice(replyCursor, "yes"), false);
  }
  navigate(chat("b"));
  const staleAutoReply = run.timer(0);
  assert.equal(playback.selectChoice(replyCursor, "yes"), true);
  staleAutoReply();
  assert.equal(state().storyMinutes, 1449);
  assert.equal(state().status, "episode-completed");

  const oldTransition = run.timer(0);
  navigate(chat("a"));
  oldTransition();
  run.assertPaused();
  assert.equal(state().cursor.episodeId, "first");
  expectRoute(playback, "b", true);
  run.restore();
  navigate(chat("b"));
  run.tick();
  assert.equal(state().cursor.episodeId, "empty_middle");
  run.restore();
  navigate(messenger);
  run.assertPaused();
  navigate(chat("b"));
  run.tick();
  expectRoute(playback, "group", true);
  assert.equal(state().storyMinutes, 1449);
  run.assertPaused();
  navigate(chat("group"));
  run.assertPaused();
  assert.deepEqual(playback.getView().choice.options.map(({ id }) => id), ["north", "south"]);
  assert.equal(playback.selectChoice(state().cursor, "south"), true);

  const oldTime = run.timer(0);
  navigate(chat("b"));
  oldTime();
  run.assertPaused();
  assert.equal(state().storyMinutes, 1451);
  navigate(chat("group"));
  run.tick();
  expectRoute(playback, "a", true);
  assert.equal(playback.send(state().cursor), false);
  const beforeReturn = state();
  navigate(chat("a"));
  assert.equal(state(), beforeReturn);
  assert.equal(playback.send(state().cursor), true);
  run.tick();
  assert.equal(state().status, "story-completed");
  assert.equal(playback.getView().route.status, "idle");
  run.assertPaused();

  const summarize = (chatId) => playback.getChatHistory(chatId)
    .map(({ message_id, sender_id, sentAtMinutes }) => [message_id, sender_id, sentAtMinutes]);
  assert.deepEqual(summarize("a"), [["first_a", "mira", 1444], ["return_a", "player", 1463]]);
  assert.deepEqual(summarize("b"), [["first_b", "lee", 1447], ["yes", "player", 1449]]);
  assert.deepEqual(summarize("group"), [["south", "player", 1451]]);
  assert.deepEqual(state().messages.map(({ message_id }) => message_id), ["first_a", "first_b", "yes", "south", "return_a"]);
});

for (const command of [message("early", "b", "lee", 5), choice("b", "early_reply")]) {
  test(`keeps an out-of-order ${command.type} locked without revealing B or scheduling a tick`, async () => {
    const game = await loadFixture((files) => {
      files["game.json"].start_episode_id = "first";
      files["game.json"].initial_chat_ids = ["a"];
      files["first.json"].commands = [command, unlock("b")];
    });
    const run = runWithClock(game);
    const { playback, navigate, state } = run;
    const initial = state();
    for (const context of [messenger, chat("a"), chat("b"), chat("unknown"), settings]) {
      const previous = playback.getView().context;
      const accepted = navigate(context);
      if (context.chatId === "b" || context.chatId === "unknown") {
        assert.equal(accepted, false);
        assert.deepEqual(playback.getView().context, previous);
      }
      const view = playback.getView();
      assert.deepEqual(view.route, { status: "blocked", reason: "CHAT_LOCKED" });
      assert.deepEqual(view.availableChats.map(({ id }) => id), ["a"]);
      assert.equal(view.choice, undefined);
      assert.deepEqual(playback.getChatHistory("b"), []);
      assert.equal(state(), initial);
      run.assertPaused();
    }
  });
}

test("event targets A after B and restores A as the control chat across episode boundaries", async () => {
  const game = await loadFixture(files => {
    files["first.json"].commands.splice(6, 1,
      { id: "remove", type: "delete_message", chat_id: "a", target_message_id: "first_a",
        sender_id: "mira", delay_ms: 80, reveal_to_player: true },
      { id: "after", type: "advance_time", minutes: 1 });
  });
  const run = runWithClock(game);
  const { playback, navigate, state } = run;
  navigate(messenger);
  for (let i = 0; i < 4; i++) run.tick();
  navigate(chat("a"));
  playback.accelerate(state().cursor);
  run.tick();
  navigate(chat("b"));
  playback.accelerate(state().cursor);
  expectRoute(playback, "a", true);
  run.assertPaused();
  assert.equal(playback.accelerate(state().cursor), false);
  navigate(chat("a"));
  const stale = run.timer(80);
  run.wait(30);
  for (const screen of [chat("b"), messenger, settings, home, blocked, { screen: "gallery" }]) {
    navigate(screen);
    run.assertPaused();
    run.wait(100);
  }
  navigate(chat("a"));
  stale();
  run.timer(50);
  run.wait(50);
  run.tick();
  assert.equal(state().messages.at(-1).chat_id, "b");
  assert.equal(playback.getChatHistory("a")[0].text, "Сообщение удалено");
  const restored = runWithClock(game);
  assert.equal(restored.playback.replaceStory(roundTrip(state())), true);
  restored.navigate(chat("b"));
  restored.assertPaused();
  expectRoute(restored.playback, "a", true);
  restored.navigate(chat("a"));
  restored.tick();
  restored.tick();
  assert.equal(restored.state().cursor.episodeId, "empty_middle");
  restored.tick();
  expectRoute(restored.playback, "group", true);
  restored.assertPaused();
});
