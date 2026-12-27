import assert from "node:assert/strict";
import test from "node:test";
import { GamePackageError } from "../src/game-package.ts";
import { GamePackageValidationError, loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import {
  advanceEpisode, createInitialStoryState, getAvailableChats, getNextStoryCommand, getPendingChoice,
  selectChoice, stepStory,
} from "../src/story-execution.ts";

const manifestFile = "game.json";
const startFile = "start.json";
const unlockFriend = { id: "meet_friend", type: "unlock_chat", chat_id: "friend" };
const friendMessage = {
  id: "greet", type: "message", chat_id: "friend", sender_id: "lee",
  message_id: "friend_greeting", text: "Увидимся в парке?", delay_ms: 100, advance_minutes: 2,
};
const groupChoice = {
  id: "reply", type: "choice", chat_id: "group", advance_minutes: 3,
  options: [{ id: "yes", message_id: "reply_yes", text: "Да, приду." }],
};

function loadFixture(edit = () => {}) {
  const files = {
    [manifestFile]: {
      format_version: 1, id: "availability", title: "Встреча в парке", player_character_id: "player",
      start_episode_id: "start", start_time: "23:58", initial_chat_ids: ["home"],
      files: { characters: "characters.json", chats: "chats.json" },
      chapters: [
        { id: "first", episodes: [{ id: "skip", file: "skip.json" }, { id: "start", file: startFile }] },
        { id: "second", episodes: [{ id: "group", file: "group.json" }] },
      ],
    },
    "characters.json": [
      { id: "player", display_name: "Игрок" }, { id: "mira", display_name: "Мира" },
      { id: "lee", display_name: "Ли" },
    ],
    "chats.json": [
      { id: "friend", title: "Ли", member_ids: ["player", "lee"] },
      { id: "group", title: "Друзья", member_ids: ["player", "mira", "lee"] },
      { id: "home", title: "Мира", member_ids: ["player", "mira"] },
    ],
    "skip.json": {
      id: "skip", commands: [{ id: "skip_unlock", type: "unlock_chat", chat_id: "group" }],
    },
    [startFile]: {
      id: "start", commands: [
        { id: "wait", type: "advance_time", minutes: 5 }, { ...unlockFriend }, { ...friendMessage },
        { ...unlockFriend, id: "meet_friend_again" },
      ],
    },
    "group.json": {
      id: "group", commands: [{ id: "join_group", type: "unlock_chat", chat_id: "group" }, structuredClone(groupChoice)],
    },
  };
  edit(files);
  return loadValidatedGamePackage({
    async readText(path) { return JSON.stringify(files[path]); },
  });
}

const restore = (state) => JSON.parse(JSON.stringify(state));

function step(game, state) {
  const result = stepStory(game, state, state.cursor);
  assert.equal(result.status, "applied");
  return result.state;
}

function advance(game, state) {
  const result = advanceEpisode(game, state, state.cursor.episodeId);
  assert.equal(result.status, "applied");
  return result.state;
}

function expectRejection(result, reason, state) {
  assert.deepEqual(result, { status: "rejected", reason, state });
  assert.equal(result.state, state);
}

function expectChats(game, state, ids) {
  assert.deepEqual(state.availableChatIds, ids);
  assert.deepEqual(getAvailableChats(game, state), ids.map((id) => game.chats.find((chat) => chat.id === id)));
}

test("unlocks two declared chats in scenario order and preserves availability across restoration and chapters", async () => {
  const game = await loadFixture();
  const initial = createInitialStoryState(game);
  expectChats(game, initial, ["home"]);
  const beforeUnlock = restore(step(game, initial));
  const opened = step(game, beforeUnlock);
  expectChats(game, opened, ["home", "friend"]);
  expectChats(game, beforeUnlock, ["home"]);
  assert.equal(opened.storyMinutes, 1443);
  assert.equal(opened.messages, beforeUnlock.messages);
  expectRejection(stepStory(game, opened, beforeUnlock.cursor), "STALE_CURSOR", opened);

  const sent = step(game, restore(opened));
  assert.deepEqual(sent.messages.map(({ sentAtMinutes }) => sentAtMinutes), [1445]);
  const reopened = step(game, sent);
  assert.equal(reopened.status, "episode-completed");
  assert.equal(reopened.availableChatIds, sent.availableChatIds);
  assert.equal(reopened.messages, sent.messages);
  assert.equal(reopened.storyMinutes, sent.storyMinutes);
  expectChats(game, reopened, ["home", "friend"]);

  const beforeGroup = restore(advance(game, restore(reopened)));
  expectChats(game, beforeGroup, ["home", "friend"]);
  assert.equal(beforeGroup.storyMinutes, 1445);
  assert.deepEqual(beforeGroup.messages, sent.messages);
  const groupOpened = restore(step(game, beforeGroup));
  expectChats(game, groupOpened, ["home", "friend", "group"]);
  const choice = getPendingChoice(game, groupOpened);
  assert.equal(choice.chat_id, "group");
  const reply = selectChoice(game, groupOpened, choice.cursor, "yes");
  assert.equal(reply.status, "applied");
  assert.deepEqual(reply.state.messages.map(({ sentAtMinutes }) => sentAtMinutes), [1445, 1448]);

  const finished = advance(game, restore(reply.state));
  expectChats(game, finished, ["home", "friend", "group"]);
  assert.equal(finished.storyMinutes, 1448);
  assert.deepEqual(finished.messages, reply.state.messages);
  expectRejection(stepStory(game, finished, beforeGroup.cursor), "STORY_COMPLETED", finished);

  for (const availableChatIds of [["home"], ["home", "friend", "group", "group"], ["friend", "home", "group"]]) {
    const corrupt = { ...groupOpened, availableChatIds };
    assert.deepEqual(getAvailableChats(game, corrupt), []);
    expectRejection(selectChoice(game, corrupt, choice.cursor, "yes"), "INVALID_CURSOR", corrupt);
  }
  const premature = { ...beforeUnlock, availableChatIds: ["home", "friend"] };
  expectRejection(stepStory(game, premature, premature.cursor), "INVALID_CURSOR", premature);
});

test("supports an explicit empty bootstrap, an ordered list and the old registry-order default", async () => {
  const empty = await loadFixture((files) => {
    files[manifestFile].initial_chat_ids = [];
    files[startFile].commands = [unlockFriend];
    // Opening a definition introduces no extra membership rules.
    files["chats.json"][0].member_ids = ["lee"];
  });
  const initial = createInitialStoryState(empty);
  expectChats(empty, initial, []);
  expectChats(empty, step(empty, initial), ["friend"]);

  const ordered = await loadFixture((files) => { files[manifestFile].initial_chat_ids = ["group", "friend"]; });
  expectChats(ordered, createInitialStoryState(ordered), ["group", "friend"]);
  const legacy = await loadFixture((files) => { delete files[manifestFile].initial_chat_ids; });
  expectChats(legacy, createInitialStoryState(legacy), ["friend", "group", "home"]);
});

for (const command of [friendMessage, groupChoice, unlockFriend]) {
  test(`playback leaves ${command.type} pending without scheduling an action`, async () => {
    const game = await loadFixture((files) => {
      files[startFile].commands = [command];
      files["group.json"].commands = [];
    });
    const state = Object.freeze(createInitialStoryState(game));
    assert.deepEqual(getNextStoryCommand(game, state), command);
    const playback = createPhonePlayback(game, {
      now: () => 0,
      schedule() { assert.fail("Unexpected timer"); },
      readStory: () => state,
      commitStory() { assert.fail("Unexpected commit"); },
    });

    playback.update({ screen: "chat", chatId: "home" }, 1, true);
    assert.equal(playback.update({ screen: "chat", chatId: command.chat_id }, 2, true), false);
    assert.equal(playback.accelerate(state.cursor), false);
    assert.equal(playback.send(state.cursor), false);
    assert.equal(playback.selectChoice(state.cursor, "yes"), false);
    assert.equal(getPendingChoice(game, state), undefined);
    expectChats(game, state, ["home"]);
    if (command.type === "unlock_chat") return;

    expectRejection(stepStory(game, state, state.cursor), "CHAT_LOCKED", state);
    if (command.type === "choice") {
      expectRejection(selectChoice(game, state, state.cursor, "yes"), "CHAT_LOCKED", state);
    }
    const forged = {
      ...state, storyMinutes: state.storyMinutes + command.advance_minutes,
      status: "episode-completed", cursor: { episodeId: "start", commandId: null },
      messages: [{
        chat_id: command.chat_id,
        sender_id: command.sender_id ?? "player",
        message_id: command.message_id ?? command.options[0].message_id,
        text: command.text ?? command.options[0].text,
        sentAtMinutes: state.storyMinutes + command.advance_minutes,
      }],
    };
    expectRejection(advanceEpisode(game, forged, "start"), "INVALID_CURSOR", forged);
  });
}

test("reports precise duplicate and unknown chat references", async () => {
  await assert.rejects(loadFixture((files) => {
    files[manifestFile].initial_chat_ids.push("missing", "home");
    files[startFile].commands[1].chat_id = "missing";
    files[startFile].commands[3].id = "meet_friend";
  }), (error) => {
    assert.ok(error instanceof GamePackageValidationError);
    assert.deepEqual(error.errors.map(({ code, file, fieldPath }) => [code, file, fieldPath]), [
      ["UNKNOWN_CHAT", manifestFile, "/initial_chat_ids/1"],
      ["DUPLICATE_ID", manifestFile, "/initial_chat_ids/2"],
      ["UNKNOWN_CHAT", startFile, "/commands/1/chat_id"],
      ["DUPLICATE_ID", startFile, "/commands/3/id"],
    ]);
    assert.ok(error.errors[1].message.includes("game.json#/initial_chat_ids/0"));
    return true;
  });
});

for (const [file, fieldPath, edit] of [
  [manifestFile, "/initial_chat_ids", (files) => { files[manifestFile].initial_chat_ids = "home"; }],
  [manifestFile, "/initial_chat_ids/0", (files) => { files[manifestFile].initial_chat_ids = [42]; }],
  [manifestFile, "/initial_chat_ids/0", (files) => { files[manifestFile].initial_chat_ids = ["INVALID"]; }],
  [startFile, "/commands/1/id", (files) => { files[startFile].commands[1].id = "INVALID"; }],
  [startFile, "/commands/1/chat_id", (files) => { delete files[startFile].commands[1].chat_id; }],
  [startFile, "/commands/1/chat_id", (files) => { files[startFile].commands[1].chat_id = "INVALID"; }],
  [startFile, "/commands/1/delay_ms", (files) => { files[startFile].commands[1].delay_ms = 10; }],
  [startFile, "/commands/1/message_id", (files) => { files[startFile].commands[1].message_id = "extra"; }],
]) {
  test(`rejects invalid availability data at ${file}#${fieldPath}`, async () => {
    await assert.rejects(loadFixture(edit), (error) => {
      assert.ok(error instanceof GamePackageError);
      assert.deepEqual([error.code, error.file, error.fieldPath], ["INVALID_STRUCTURE", file, fieldPath]);
      return true;
    });
  });
}
