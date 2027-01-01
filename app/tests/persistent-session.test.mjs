import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";

const fixture = new URL("./fixtures/game-v1-media/", import.meta.url);
const savedAt = "2026-12-27T15:00:00Z";
const park = { screen: "chat", chatId: "park_chat" };
const aux = { screen: "chat", chatId: "aux" };
const home = { screen: "home" };
const settings = { speed: 2, autoReplies: true, blur: false, showChoiceConsequences: false };

async function loadFixture(gameId = "media_fixture") {
  const game = await loadValidatedGamePackage({
    async readText(path) {
      if (path === "second.json") {
        return JSON.stringify({
          id: "second",
          commands: [{
            id: "gif", type: "message", message_id: "gif", chat_id: "aux", sender_id: "mira",
            media_id: "fountain", advance_minutes: 2,
          }],
        });
      }
      const data = JSON.parse(await readFile(new URL(path, fixture), "utf8"));
      if (path === "game.json") {
        data.id = gameId;
        data.initial_chat_ids = ["park_chat"];
        data.chapters.push({ id: "chapter_two", episodes: [{ id: "second", file: "second.json" }] });
      } else if (path === "chats.json") {
        data.push({ id: "aux", title: "Второй чат", member_ids: ["player", "mira"] });
      } else if (path === "attachments.json") {
        data.commands.splice(3, 1,
          { id: "unlock", type: "unlock_chat", chat_id: "aux" },
          { id: "wait", type: "advance_time", minutes: 12 },
          {
            id: "choose", type: "choice", chat_id: "aux", advance_minutes: 3,
            options: [
              { id: "yes", message_id: "yes", text: "Да." },
              { id: "later", message_id: "later", text: "Позже." },
            ],
          },
        );
      }
      return JSON.stringify(data);
    },
  });
  const media = await prepareGameMedia(game, {
    find: (path) => ({ url: `/fixture/${path}`, readBytes: () => readFile(new URL(path, fixture)) }),
  });
  return { game, media };
}

const setup = loadFixture();

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

// The fake only moves JSON. All reads and writes go through the production repository and codec.
function disk(id = "media_fixture") {
  const files = new Map();
  const writes = [];
  const readErrors = new Map();
  const gates = [];
  let writing = false;
  const key = ({ gameId, kind, slotId }) => `${gameId}/${kind}${slotId === undefined ? "" : `/${slotId}`}`;
  return {
    files, writes, readErrors,
    read(kind, slotId) {
      const raw = files.get(key({ gameId: id, kind, slotId }));
      return raw === undefined ? undefined : JSON.parse(raw);
    },
    hold(kind) {
      const started = deferred();
      const finish = deferred();
      gates.push({ kind, started, finish });
      return { started: started.promise, finish: finish.resolve, fail: finish.reject };
    },
    repository: () => createSaveRepository({
      async read(address) {
        const name = key(address);
        if (readErrors.has(name)) throw readErrors.get(name);
        return files.get(name) ?? null;
      },
      async write(address, json) {
        assert.equal(writing, false, "конкурентная запись");
        writing = true;
        try {
          const record = JSON.parse(json);
          writes.push(record);
          const index = gates.findIndex(({ kind }) => kind === address.kind);
          if (index >= 0) {
            const [gate] = gates.splice(index, 1);
            gate.started.resolve(record);
            await gate.finish.promise;
          }
          files.set(key(address), json);
        } finally {
          writing = false;
        }
      },
      async listSlots(gameId) {
        const prefix = `${gameId}/slot/`;
        return [...files.keys()].filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length)).sort();
      },
    }),
  };
}

function clock() {
  let now = 0;
  const timers = new Map();
  return {
    timers,
    now: () => now,
    schedule(delay, callback) {
      timers.set(callback, now + delay);
      return () => timers.delete(callback);
    },
    tick(delta = 0) {
      now += delta;
      for (const [callback, due] of [...timers]) {
        if (due <= now && timers.delete(callback)) callback();
      }
    },
  };
}

async function open(storage) {
  const { game, media } = await setup;
  const time = clock();
  const result = await openPersistentSession(game, { ...time, media, repository: storage.repository(), savedAt: () => savedAt });
  return { result, time };
}

async function session(storage) {
  const { result, time } = await open(storage);
  assert.equal(result.status, "ready", result.error?.message);
  return { play: result.session, time };
}

function receive(play) {
  assert.equal(play.accelerate(play.getStory().cursor), true);
}

function send(play) {
  assert.equal(play.send(play.getStory().cursor), true);
}

const ids = (story) => story.messages.map(({ message_id }) => message_id);
const opened = (play) => play.getCollection().openedMediaIds;

test("keeps read IDs across replays and earlier slots and isolates games sharing message IDs", async () => {
  const storage = disk();
  const { play, time } = await session(storage);
  await play.saveSlot("before");
  play.activate(park);
  assert.equal(play.isMessageRead("greeting"), false);
  const [stale] = time.timers.keys();
  play.activate(home);
  stale();
  assert.equal(play.isMessageRead("greeting"), false);
  play.activate(park);
  receive(play);
  receive(play);
  play.setSettings(settings);
  play.activate(home);
  await play.flush();
  assert.deepEqual(storage.read("profile").readMessageIds, ["greeting", "park_photo"]);
  assert.deepEqual(storage.read("profile").settings, settings);
  assert.deepEqual(storage.read("profile").collection.openedMediaIds, ["park_chat"]);
  assert.equal("readMessageIds" in storage.read("current"), false);
  assert.equal("readMessageIds" in storage.read("slot", "before"), false);

  const { play: reopened } = await session(storage);
  assert.deepEqual(reopened.getStory(), play.getStory());
  assert.equal(reopened.isMessageRead("park_photo"), true);
  assert.equal(reopened.isMessageRead("gif"), false);
  const start = storage.writes.length;
  for (const reset of [() => reopened.loadSlot("before"), reopened.startNewStory]) {
    await reset();
    assert.deepEqual(ids(reopened.getStory()), []);
    assert.equal(reopened.isMessageRead("greeting"), true);
    reopened.activate(park);
    receive(reopened);
    reopened.activate(home);
    await reopened.flush();
  }
  assert.deepEqual(storage.writes.slice(start).map(({ kind }) => kind), Array(4).fill("current"));

  const { game, media } = await loadFixture("other_fixture");
  const other = await openPersistentSession(game, {
    ...clock(), media, repository: storage.repository(), savedAt: () => savedAt,
  });
  assert.equal(other.status, "ready");
  assert.equal(other.session.isMessageRead("greeting"), false);
  other.session.activate(park);
  receive(other.session);
  await other.session.flush();
  assert.equal(other.session.isMessageRead("greeting"), true);
  assert.deepEqual(JSON.parse(storage.files.get("other_fixture/profile")).readMessageIds, ["greeting"]);
  assert.deepEqual(storage.read("profile").readMessageIds, ["greeting", "park_photo"]);
});

test("autosaves executed steps, restores choices and reconciles only delivered media", async () => {
  const storage = disk();
  const { play, time } = await session(storage);
  assert.equal(play.getAutosaveStatus().status, "saved");
  assert.equal(time.timers.size, 0);
  assert.equal(play.activate(aux), false);
  assert.equal(play.activate(park), true);
  const [cancelled] = time.timers.keys();
  play.activate(home);
  cancelled();
  time.tick(1000);
  assert.equal(play.send(play.getStory().cursor), false);
  await play.flush();
  assert.deepEqual(storage.writes, []);

  play.activate(park);
  receive(play);
  await play.flush();
  assert.equal(storage.read("current").story.cursor.commandId, "show_park");
  receive(play);
  play.activate(home);
  await play.flush();
  assert.deepEqual(storage.writes.slice(-2).map(({ kind }) => kind), ["profile", "current"]);
  assert.deepEqual(storage.read("profile").collection.openedMediaIds, ["park_chat"]);
  assert.equal(play.getGalleryResource("park_chat").url, "/fixture/media/park.png");
  assert.equal(storage.read("current").saved_at, savedAt);
  play.setSettings(settings);
  await play.flush();
  assert.equal(storage.writes.at(-1).kind, "profile");
  play.setSettings({ ...settings });
  await play.flush();
  assert.deepEqual(storage.writes.slice(-2).map(({ kind }) => kind), ["current", "profile"]);

  play.activate(park);
  send(play);
  await play.flush();
  assert.equal(storage.read("current").story.cursor.commandId, "unlock");
  time.tick();
  await play.flush();
  assert.deepEqual(storage.read("current").story.availableChatIds, ["park_chat", "aux"]);
  time.tick();
  await play.flush();
  const pending = storage.read("current").story;
  assert.equal(pending.storyMinutes, 559);
  assert.equal(pending.cursor.commandId, "choose");
  play.activate(home);

  const resumed = await session(storage);
  assert.deepEqual(resumed.play.getStory(), pending);
  assert.deepEqual(resumed.play.getSettings(), settings);
  assert.deepEqual(opened(resumed.play), ["park_chat"]);
  assert.equal(resumed.time.timers.size, 0);
  assert.equal(resumed.play.getView().choice, undefined);
  const before = storage.writes.length;
  resumed.play.activate(aux);
  resumed.time.tick(5000);
  assert.deepEqual(resumed.play.getView().choice.options.map(({ id }) => id), ["yes", "later"]);
  assert.equal(resumed.play.selectChoice(pending.cursor, "invalid"), false);
  await resumed.play.flush();
  assert.equal(storage.writes.length, before);
  assert.equal(resumed.play.selectChoice(pending.cursor, "later"), true);
  assert.equal(resumed.play.selectChoice(pending.cursor, "later"), false);
  await resumed.play.flush();
  assert.equal(storage.read("current").story.status, "episode-completed");
  resumed.time.tick();
  await resumed.play.flush();
  assert.equal(storage.read("current").story.cursor.episodeId, "second");
  receive(resumed.play);
  await resumed.play.flush();
  resumed.time.tick();
  await resumed.play.flush();
  assert.equal(storage.read("current").story.status, "story-completed");
  assert.deepEqual(ids(storage.read("current").story), ["greeting", "park_photo", "reply_photo", "later", "gif"]);
  assert.equal(storage.read("current").story.storyMinutes, 564);

  storage.files.delete("media_fixture/profile");
  storage.files.set("media_fixture/current", JSON.stringify({ ...storage.read("current"), story: pending }));
  const recovered = await session(storage);
  await recovered.play.flush();
  assert.deepEqual(recovered.play.getStory(), pending);
  assert.deepEqual(recovered.play.getSettings(), { speed: 1, autoReplies: false, blur: true, showChoiceConsequences: false });
  assert.deepEqual(storage.read("profile").collection.openedMediaIds, ["park_chat"]);
  assert.equal(storage.writes.at(-1).kind, "profile");
  assert.equal(recovered.time.timers.size, 0);
  assert.deepEqual(storage.read("profile").readMessageIds, []);

  storage.files.delete("media_fixture/current");
  const noCurrent = await session(storage);
  await noCurrent.play.flush();
  assert.deepEqual(opened(noCurrent.play), ["park_chat"]);
  assert.deepEqual(ids(noCurrent.play.getStory()), []);
  assert.equal(storage.read("current"), undefined);
});

test("initialization reports corrupt, incompatible and I/O errors before timers or writes and supports retry", async () => {
  const storage = disk();
  for (const [kind, json, code] of [
    ["current", "{", "INVALID_JSON"],
    ["current", '{"save_version":2}', "UNSUPPORTED_VERSION"],
    ["profile", "[]", "INVALID_FIELD"],
  ]) {
    const key = `media_fixture/${kind}`;
    storage.files.set(key, json);
    const { result, time } = await open(storage);
    assert.equal(result.status, "error");
    assert.equal(result.error.code, code);
    assert.equal(time.timers.size, 0);
    assert.deepEqual(storage.writes, []);
    assert.equal(storage.files.get(key), json);
    storage.files.delete(key);
    const attempt = result.retry();
    assert.equal(result.retry(), attempt);
    assert.equal((await attempt).status, "ready");
  }
  storage.readErrors.set("media_fixture/current", new Error("disconnected"));
  const { result, time } = await open(storage);
  assert.equal(result.status, "error");
  assert.equal(result.error.code, "IO");
  assert.equal(time.timers.size, 0);
  assert.deepEqual(storage.writes, []);
});

test("serializes deferred writes and retries the newest dirty profile and current after failure", async () => {
  const storage = disk();
  const { play } = await session(storage);
  play.activate(park);
  const first = storage.hold("current");
  receive(play);
  assert.deepEqual(ids((await first.started).story), ["greeting"]);
  const profile = storage.hold("profile");
  receive(play);
  play.setSettings(settings);
  let flushed = false;
  const waiting = play.flush().then(() => { flushed = true; });
  await Promise.resolve();
  assert.equal(flushed, false);
  assert.equal(play.getAutosaveStatus().status, "pending");
  assert.deepEqual(storage.writes.map(({ kind }) => kind), ["profile", "current"]);

  first.finish();
  assert.deepEqual((await profile.started).collection.openedMediaIds, ["park_chat"]);
  const failure = assert.rejects(waiting, /disk full/);
  profile.fail(new Error("disk full"));
  await failure;
  assert.equal(play.getAutosaveStatus().status, "error");
  assert.deepEqual(ids(storage.read("current").story), ["greeting"]);
  assert.deepEqual(storage.read("profile").readMessageIds, ["greeting"]);
  send(play);
  const latestSettings = { ...settings, speed: 0.5 };
  play.setSettings(latestSettings);
  assert.equal(play.getAutosaveStatus().status, "error");

  const latestWrite = storage.hold("current");
  const retry = play.retryAutosave();
  assert.deepEqual(ids((await latestWrite.started).story), ["greeting", "park_photo", "reply_photo"]);
  assert.deepEqual(storage.read("profile").settings, latestSettings);
  assert.deepEqual(storage.read("profile").readMessageIds, ["greeting", "park_photo", "reply_photo"]);
  assert.deepEqual(storage.read("profile").collection.openedMediaIds, ["park_chat"]);
  assert.equal(play.getAutosaveStatus().status, "pending");
  latestWrite.finish();
  await retry;
  assert.equal(play.getAutosaveStatus().status, "saved");
  assert.deepEqual(storage.read("current").story, play.getStory());
  assert.deepEqual(storage.writes.map(({ kind }) => kind), ["profile", "current", "profile", "profile", "current"]);

});

test("slots are explicit, switching waits for earlier writes and cancels previous callbacks", async () => {
  const storage = disk();
  const { play, time } = await session(storage);
  assert.deepEqual(await play.inspectSlot("empty"), { slotId: "empty", status: "empty" });
  play.activate(park);
  receive(play);
  await play.saveSlot("early");
  receive(play);
  play.setSettings(settings);
  await play.saveSlot("late");
  const early = storage.read("slot", "early");
  const late = storage.read("slot", "late");
  await assert.rejects(play.saveSlot("early"), /занят/);
  const before = storage.writes.length;
  await play.saveSlot("late", { overwrite: true });
  assert.equal(storage.writes.length, before + 1);
  assert.deepEqual(storage.read("slot", "early"), early);
  assert.notDeepEqual(early.story, late.story);
  storage.files.set("media_fixture/slot/broken", "{");
  const entries = await play.listSlots();
  assert.deepEqual(entries.map(({ slotId, status }) => [slotId, status]), [
    ["broken", "error"], ["early", "saved"], ["late", "saved"],
  ]);
  assert.equal(entries[0].error.code, "INVALID_JSON");
  assert.deepEqual(entries[1], {
    slotId: "early", status: "saved", savedAt, chapterId: "chapter", episodeId: "attachments", storyMinutes: 540,
  });

  send(play);
  const [oldControl] = time.timers.keys();
  const pendingWrite = storage.hold("current");
  const switchWrite = storage.hold("current");
  assert.equal((await pendingWrite.started).story.cursor.commandId, "unlock");
  const load = play.loadSlot("early");
  assert.equal(play.isSwitchingStory(), true);
  assert.equal(play.activate(park), false);
  await assert.rejects(play.startNewStory(), /переключение/);
  oldControl();
  assert.equal(play.getStory().cursor.commandId, "unlock");
  pendingWrite.finish();
  assert.deepEqual((await switchWrite.started).story, early.story);
  assert.equal(play.getStory().cursor.commandId, "unlock");
  switchWrite.finish();
  await load;
  await play.flush();
  oldControl();
  assert.equal(play.isSwitchingStory(), false);
  assert.deepEqual(play.getView().context, home);
  assert.deepEqual(play.getStory(), early.story);
  assert.deepEqual(storage.read("current").story, early.story);
  assert.deepEqual(play.getSettings(), settings);
  assert.deepEqual(opened(play), ["park_chat"]);
  assert.deepEqual(storage.read("slot", "late"), late);

  play.activate(park);
  assert.deepEqual([...time.timers.values()], [300]);
  receive(play);
  send(play);
  await play.flush();
  assert.equal(storage.read("current").story.cursor.commandId, "unlock");
  const [cancelledByStart] = time.timers.keys();
  await play.startNewStory();
  cancelledByStart();
  assert.deepEqual(ids(play.getStory()), []);
  assert.deepEqual(storage.read("current").story, play.getStory());
  assert.deepEqual(opened(play), ["park_chat"]);
  assert.deepEqual(storage.read("profile").settings, settings);
  assert.deepEqual(storage.read("slot", "late"), late);
  assert.equal(storage.files.get("media_fixture/slot/broken"), "{");
  assert.equal(time.timers.size, 0);
});

test("failed current writes and failed slot switches preserve usable progress and durable profile", async () => {
  const storage = disk();
  const original = await session(storage);
  original.play.activate(park);
  receive(original.play);
  await original.play.flush();
  const early = storage.read("current");
  receive(original.play);
  await original.play.saveSlot("with-media");
  const slot = storage.read("slot", "with-media");
  original.play.activate(home);

  storage.files.set("media_fixture/current", JSON.stringify(early));
  storage.files.delete("media_fixture/profile");
  storage.files.set("media_fixture/slot/broken", "{");
  const { play, time } = await session(storage);
  play.activate(park);
  const [oldIncoming] = time.timers.keys();
  time.tick(150);
  await assert.rejects(play.loadSlot("broken"), { code: "INVALID_JSON" });
  await assert.rejects(play.loadSlot("missing"), /пуст/);
  assert.deepEqual([...time.timers.values()], [600]);

  const write = storage.hold("current");
  const load = play.loadSlot("with-media");
  const rejected = assert.rejects(load, /replace failed/);
  await write.started;
  assert.deepEqual(storage.read("profile").collection.openedMediaIds, ["park_chat"]);
  assert.deepEqual(opened(play), []);
  write.fail(new Error("replace failed"));
  await rejected;
  assert.deepEqual(opened(play), ["park_chat"]);
  assert.deepEqual(play.getStory(), early.story);
  assert.deepEqual(storage.read("current"), early);
  assert.deepEqual(storage.read("slot", "with-media"), slot);
  oldIncoming();
  assert.deepEqual(play.getStory(), early.story);
  assert.deepEqual(play.getView().context, park);
  assert.deepEqual([...time.timers.values()], [750]);

  const current = storage.hold("current");
  receive(play);
  const failed = assert.rejects(play.flush(), /autosave failed/);
  await current.started;
  current.fail(new Error("autosave failed"));
  await failed;
  assert.deepEqual(storage.read("current"), early);
  assert.deepEqual(opened(play), ["park_chat"]);
  assert.deepEqual(ids(play.getStory()), ["greeting", "park_photo"]);
  await assert.rejects(play.startNewStory(), /autosave failed/);
  await play.retryAutosave();
  assert.deepEqual(storage.read("current").story, play.getStory());
  assert.equal(play.getAutosaveStatus().status, "saved");
});

const group = { screen: "chat", chatId: "group" };
const direct = { screen: "chat", chatId: "private" };
const pollsRoot = new URL("./fixtures/game-v1-polls/", import.meta.url);

async function sessionFixture(edit = () => {}, root = pollsRoot, mediaRoot = fixture) {
  const game = await loadValidatedGamePackage({
    async readText(path) {
      const data = JSON.parse(await readFile(new URL(path, root), "utf8"));
      edit(path, data);
      return JSON.stringify(data);
    },
  });
  const media = await prepareGameMedia(game, {
    find: path => ({ url: "/fixture/" + path, readBytes: () => readFile(new URL(path, mediaRoot)) }),
  });
  const storage = disk(game.manifest.id);
  return {
    storage,
    async start() {
      const time = clock();
      const result = await openPersistentSession(game, { ...time, media, repository: storage.repository(), savedAt: () => savedAt });
      assert.equal(result.status, "ready", result.error?.message);
      return { play: result.session, time };
    },
  };
}

test("replays read messages with normal effects and stops at decisions and context changes", async () => {
  const root = new URL("./fixtures/game-v1-transfers/", import.meta.url);
  const scene = JSON.parse(await readFile(new URL("conditional-scene.json", root), "utf8"));
  const planning = { screen: "chat", chatId: "planning" };
  const walk = { screen: "chat", chatId: "walk" };
  const { start, storage } = await sessionFixture((path, data) => {
    if (path === "game.json") data.chapters = [{ id: "evening", episodes: [data.chapters[0].episodes[0]] }];
    if (path === "start.json") {
      data.commands = scene.commands;
      data.commands[1].delay_ms = 5000;
      data.commands.splice(2, 0, ...["solo", "continuation"].map(id => ({
        id, type: "choice", chat_id: "planning", advance_minutes: 1,
        options: [{ id, message_id: id, text: id, effects: [{ op: "add", variable_id: "trust", value: 1 }] }],
      })));
      // The unvisited branch has deliberately identical text and a different stable ID.
      data.commands.find(({ id }) => id === "greet_undecided").text = data.commands[1].text;
      data.commands.find(({ id }) => id === "common").delay_ms = 5000;
    }
  }, root, root);
  const first = await start();
  await first.play.saveSlot("before");

  function controls({ play, time }) {
    return {
      open() {
        play.activate({ screen: "messenger" });
        time.tick(); // false bootstrap condition
        play.activate(planning);
      },
      toggle: () => assert.equal(play.toggleReadAcceleration("planning"), true),
      choose(id) {
        const { choice, chatContextToken } = play.getView();
        assert.equal(play.selectChoice(choice.cursor, id, chatContextToken), true);
      },
      tick(delay = 0) {
        assert.equal(time.timers.size, 1);
        time.tick(delay);
      },
      noTimer() { assert.equal(time.timers.size, 0); },
    };
  }
  const a = controls(first);
  a.open();
  a.toggle();
  a.tick(4999);
  assert.deepEqual(ids(first.play.getStory()), []);
  a.tick(1);
  a.noTimer();
  assert.equal(first.play.getView().acceleratedChoice, false);
  a.choose("solo");
  a.tick(); // normal series continuation
  assert.equal(first.play.getView().accelerateRead, false);
  a.noTimer();
  a.choose("agree");
  a.tick(); // unlock
  first.play.activate(walk);
  a.tick(450);
  a.tick(); // false alternative
  first.play.activate(planning);
  for (let i = 0; i < 3; i++) a.tick(); // two conditions and variable effects
  a.tick(5000);
  a.tick(); // last false condition
  a.tick(); // episode completion
  const ordinary = first.play.getStory();
  assert.equal(ordinary.status, "story-completed");
  assert.deepEqual(opened(first.play), ["park"]);
  await first.play.saveSlot("after");
  await first.play.flush();

  const second = await start();
  const { play, time } = second;
  const b = controls(second);
  await play.loadSlot("before");
  b.open();
  assert.equal(play.getView().accelerateRead, false);
  b.tick(1250);
  const [normal] = time.timers.keys();
  b.toggle();
  const [fast] = time.timers.keys();
  normal();
  b.toggle();
  fast();
  b.tick(3749);
  assert.deepEqual(ids(play.getStory()), []);
  b.toggle();
  const [away] = time.timers.keys();
  play.activate({ screen: "gallery" });
  away();
  b.noTimer();
  play.activate(planning);
  assert.equal(play.getView().accelerateRead, false);
  b.toggle();
  b.tick(99);
  assert.deepEqual(ids(play.getStory()), []);
  b.tick(1);
  assert.deepEqual(ids(play.getStory()), ["intro"]);
  assert.equal(play.getView().acceleratedChoice, true);
  b.tick(99);
  assert.deepEqual(ids(play.getStory()), ["intro"]);
  b.tick(1);
  assert.deepEqual(ids(play.getStory()), ["intro", "solo"]);
  b.tick(100);
  b.noTimer();
  assert.equal(play.getView().accelerateRead, false);
  assert.equal(play.toggleReadAcceleration("planning"), false);
  assert.equal(play.isMessageRead("discuss_reply"), false);
  b.choose("agree");
  b.tick();
  assert.equal(play.toggleReadAcceleration("planning"), false);
  play.activate(walk);
  assert.equal(play.getView().accelerateRead, false);
  assert.equal(play.toggleReadAcceleration("walk"), true);
  b.tick(100);
  b.tick();
  assert.equal(play.getView().accelerateRead, false);
  play.activate(planning);
  b.toggle();
  for (let i = 0; i < 6; i++) b.tick(100);
  assert.deepEqual(play.getStory(), ordinary);
  assert.equal(play.getSettings().autoReplies, false);
  await play.flush();
  assert.deepEqual(storage.read("current").story, storage.read("slot", "after").story);

  await play.loadSlot("before");
  b.open();
  b.toggle();
  for (let i = 0; i < 3; i++) b.tick(100);
  b.choose("discuss");
  b.toggle();
  b.tick(); // unlock
  b.tick(); // false media alternative
  b.tick(349);
  assert.equal(play.isMessageRead("greet_undecided"), false);
  b.tick(1);
  assert.equal(play.isMessageRead("greet_undecided"), true);
  assert.equal(play.getView().accelerateRead, true);
  await play.loadSlot("after");
  b.noTimer();
  assert.deepEqual(play.getStory(), ordinary);
  assert.equal(play.getView().accelerateRead, false);
  assert.equal(play.isMessageRead("greet_undecided"), true);
});

function pollAction(play, optionId) {
  const { cursor, contextToken, chat_id, message_id } = play.getView().poll;
  return { cursor, contextToken, chatId: chat_id, messageId: message_id, optionId };
}

function cast(play, optionId) {
  const action = pollAction(play, optionId);
  assert.equal(play.selectPollOption(action), true);
  assert.equal(play.selectPollOption(action), false);
}

test("poll bootstrap and navigation require a fresh action in the open group", async () => {
  const { storage, start } = await sessionFixture();
  const { play, time } = await start();
  play.setSettings(settings);
  await play.flush();
  const initial = play.getStory();
  for (const context of [{ screen: "messenger" }, direct, { screen: "contacts" },
    { screen: "social", appId: "courtyard" }, { screen: "settings" }, { screen: "gallery" }, home, { screen: "blocked" }]) {
    assert.equal(play.activate(context), true);
    const view = play.getView();
    assert.deepEqual(view.context, context);
    assert.equal(view.route.chat.id, group.chatId);
    assert.equal(view.route.waitingForChat, true);
    assert.equal(view.poll, undefined);
    assert.equal(JSON.stringify(view).includes("Куда пойдём?"), false);
    assert.equal(play.activate(group), true);
    const { poll, choice } = play.getView();
    assert.equal(choice, undefined);
    assert.equal(poll.sender_id, "mira");
    assert.equal(poll.message_id, "place_vote");
    assert.equal(poll.question, "Куда пойдём?");
    assert.ok(poll.options[0].consequence_hint);
    assert.doesNotMatch(JSON.stringify(poll), /npc_votes|tie_break_order|effects|winnerId|counts/);
    const action = pollAction(play, "park");
    assert.equal(poll.contextToken, action.contextToken);
    assert.equal(play.send(poll.cursor), false);
    assert.equal(play.accelerate(poll.cursor), false);
    assert.equal(play.selectChoice(poll.cursor, "park"), false);
    for (const wrong of [{ chatId: "private" }, { messageId: "drink_vote" }, { optionId: "tea" },
      { cursor: { ...poll.cursor, commandId: "drink" } }, { contextToken: Symbol() }]) {
      assert.equal(play.selectPollOption({ ...action, ...wrong }), false);
    }
    play.activate(context);
    assert.equal(play.selectPollOption(action), false);
    play.activate(group);
    assert.notEqual(play.getView().poll.contextToken, action.contextToken);
    assert.equal(play.selectPollOption(action), false);
    assert.equal(time.timers.size, 0);
    time.tick(10000);
    assert.equal(play.getStory(), initial);
    assert.deepEqual(play.getChatHistory("group"), []);
    assert.deepEqual(play.getPollResults("group"), []);
  }
  await play.flush();
  assert.deepEqual(storage.writes.map(r => r.kind), ["profile"]);
});

test("locked group gives only CHAT_LOCKED and never schedules a poll", async () => {
  const { storage, start } = await sessionFixture((path, data) => {
    if (path === "game.json") data.initial_chat_ids = ["private"];
  });
  const { play, time } = await start();
  play.activate(direct);
  assert.equal(play.activate(group), false);
  assert.deepEqual(play.getView().route, { status: "blocked", reason: "CHAT_LOCKED" });
  assert.equal(play.getView().poll, undefined);
  assert.equal(time.timers.size, 0);
  await play.flush();
  assert.deepEqual(storage.writes, []);
});

test("poll rejection reports overflow, keeps the question and allows a different vote", async () => {
  const { storage, start } = await sessionFixture((path, data) => {
    if (path !== "plan.json") return;
    const option = data.commands[0].options[0];
    option.vote_effects.push({ op: "set", variable_id: "score", value: Number.MAX_SAFE_INTEGER });
    option.winner_effects.push({ op: "add", variable_id: "score", value: 1 });
  });
  const { play, time } = await start();
  play.activate(group);
  const initial = play.getStory();
  const action = pollAction(play, "park");
  assert.equal(play.selectPollOption(action), false);
  assert.equal(play.getRejection(), "VARIABLE_OVERFLOW");
  assert.equal(play.getStory(), initial);
  assert.deepEqual(pollAction(play, "park"), action);
  assert.equal(time.timers.size, 0);
  await play.flush();
  assert.deepEqual(storage.writes, []);
  cast(play, "pier");
  assert.equal(play.getRejection(), undefined);
  await play.flush();
  assert.equal(storage.writes.length, 1);
});

test("delayed message and auto-reply callbacks cannot vote, even after restart or slot load", async () => {
  const { storage, start } = await sessionFixture((path, data) => {
    if (path === "media.json") data.push({ id: "park", kind: "image", path: "media/park.png", collectible: true });
    if (path === "plan.json") data.commands.unshift(
      { id: "photo", type: "message", sender_id: "lev", chat_id: "group", message_id: "photo", media_id: "park" },
      { id: "reply", type: "choice", chat_id: "group", options: [{ id: "ok", text: "Да", message_id: "ok" }] },
    );
  });
  const { play, time } = await start();
  play.setSettings(settings);
  play.activate(group);
  const [delayed] = time.timers.keys();
  receive(play);
  const [automatic] = time.timers.keys();
  time.tick();
  const old = pollAction(play, "park");
  delayed();
  automatic();
  await play.flush();
  assert.equal(time.timers.size, 0);
  assert.deepEqual(ids(storage.read("current").story), ["photo", "ok"]);
  await play.saveSlot("waiting");
  const { play: resumed } = await start();
  resumed.activate(group);
  assert.equal(resumed.selectPollOption(old), false);
  const pending = pollAction(resumed, "park");
  const count = storage.writes.length;
  cast(resumed, "park");
  await resumed.flush();
  assert.equal(storage.writes.length, count + 1);
  assert.equal(resumed.getPollResults("group")[0].messageIndex, 2);
  assert.deepEqual(ids(resumed.getStory()), ["photo", "ok", "place_vote"]);
  await resumed.loadSlot("waiting");
  resumed.activate(group);
  assert.equal(resumed.selectPollOption(pending), false);
  assert.deepEqual(resumed.getPollResults("group"), []);
  cast(resumed, "pier");
  await resumed.startNewStory();
  assert.deepEqual(resumed.getStory().messages, []);
  assert.deepEqual(resumed.getSettings(), settings);
  assert.deepEqual(opened(resumed), ["park"]);
  assert.equal((await resumed.inspectSlot("waiting")).status, "saved");
});

test("poll snapshots survive write failure, restart, branch cancellation and alternate slot routes", async () => {
  const { storage, start } = await sessionFixture();
  const { play } = await start();
  play.setSettings(settings);
  play.activate(group);
  await play.saveSlot("before");
  const failure = storage.hold("current");
  const revision = play.getRevision();
  cast(play, "park");
  assert.equal(play.getRevision(), revision + 1);
  const snapshot = await failure.started;
  assert.deepEqual(snapshot.story, play.getStory());
  assert.equal(snapshot.story.storyMinutes, 542);
  assert.equal(snapshot.story.cursor.commandId, "drink");
  assert.equal(snapshot.story.variables.park_won, true);
  const failed = assert.rejects(play.flush(), /disk full/);
  failure.fail(new Error("disk full"));
  await failed;
  assert.equal(play.getAutosaveStatus().status, "error");
  assert.equal(storage.read("current"), undefined);
  await play.retryAutosave();
  assert.deepEqual(storage.read("current"), snapshot);
  await play.saveSlot("after");

  const { play: resumed, time } = await start();
  assert.deepEqual(resumed.getStory(), snapshot.story);
  resumed.activate(group);
  cast(resumed, "coffee");
  await resumed.flush();
  cast(resumed, "walk");
  await resumed.flush();
  assert.equal(resumed.getStory().variables.score, 18);
  const results = resumed.getPollResults("group");
  assert.deepEqual(results.map(r => [r.pollOptionId, r.winnerId, r.messageIndex, r.sentAtMinutes]),
    [["park", "park", 0, 542], ["coffee", "tea", 1, 542], ["walk", "bus", 2, 542]]);
  assert.deepEqual(results[2].counts, { walk: 1, bus: 1, bike: 0 });
  assert.deepEqual(resumed.getPollResults("private"), []);
  assert.deepEqual(resumed.getChatHistory("group").map(m => m.message_id), results.map(r => r.message_id));
  assert.equal(time.timers.size, 1);
  const [cancelledBranch] = time.timers.keys();
  resumed.activate(direct);
  cancelledBranch();
  assert.equal(resumed.getStory().cursor.commandId, "route");
  assert.equal(resumed.getView().route.chat.id, "group");
  resumed.activate(group);
  time.tick();
  assert.equal(resumed.getStory().cursor.episodeId, "park");
  assert.deepEqual(resumed.getView().context, group);
  assert.equal(resumed.getView().route.chat.id, "private");
  assert.equal(time.timers.size, 0);
  resumed.activate(direct);
  time.tick(499);
  assert.deepEqual(resumed.getChatHistory("private"), []);
  time.tick(1);
  assert.equal(resumed.getChatHistory("private")[0].message_id, "gate");
  time.tick();
  assert.equal(resumed.getStory().status, "story-completed");
  await resumed.loadSlot("after");
  assert.deepEqual(resumed.getStory(), snapshot.story);
  resumed.activate(group);
  const old = pollAction(resumed, "coffee");
  const gate = storage.hold("current");
  cast(resumed, "tea");
  await gate.started;
  cast(resumed, "walk");
  const [stale] = time.timers.keys();
  const loading = resumed.loadSlot("before");
  assert.equal(resumed.selectPollOption(old), false);
  gate.finish();
  await loading;
  resumed.activate(group);
  stale();
  assert.deepEqual(storage.read("current").story, resumed.getStory());
  assert.equal(resumed.getView().poll.id, "place");
  assert.equal(resumed.selectPollOption(old), false);
  cast(resumed, "pier");
  cast(resumed, "tea");
  cast(resumed, "walk");
  time.tick();
  assert.equal(resumed.getStory().variables.score, 11);
  assert.equal(resumed.getStory().cursor.episodeId, "pier");
  assert.equal(time.timers.size, 0);
  resumed.activate(direct);
  time.tick();
  time.tick();
  await resumed.flush();
  assert.deepEqual(ids(storage.read("current").story), ["place_vote", "drink_vote", "travel_vote", "boat"]);
  assert.equal(resumed.getStory().status, "story-completed");
  assert.deepEqual(storage.read("slot", "after").story, snapshot.story);
});

test("a poll ending an episode keeps control in the group until the next explicit chat", async () => {
  const { storage, start } = await sessionFixture((path, data) => {
    if (path === "plan.json") data.commands.length = 1;
  });
  const { play, time } = await start();
  play.activate(group);
  cast(play, "park");
  assert.equal(play.getStory().status, "episode-completed");
  play.activate({ screen: "messenger" });
  time.tick();
  assert.equal(play.getStory().status, "episode-completed");
  await play.flush();
  assert.equal(storage.writes.length, 1);
  const { play: resumed, time: clock } = await start();
  resumed.activate(direct);
  clock.tick();
  assert.equal(resumed.getView().route.chat.id, group.chatId);
  resumed.activate(group);
  clock.tick();
  assert.equal(resumed.getView().route.chat.id, direct.chatId);
  assert.equal(clock.timers.size, 0);
  assert.deepEqual(resumed.getView().context, group);
  await resumed.flush();
});

const eventsRoot = new URL("./fixtures/game-v1-message-events/", import.meta.url);

test("events autosave atomically across retries, restart, manual slots and alternate routes", async () => {
  const { storage, start } = await sessionFixture(undefined, eventsRoot);
  const { play, time } = await start();
  play.setSettings(settings);
  play.activate(group);
  receive(play);
  await play.flush();
  const fail = storage.hold("current");
  const [expired] = time.timers.keys();
  time.tick(100);
  const reacted = await fail.started;
  assert.deepEqual(reacted.story, play.getStory());
  assert.equal(reacted.story.cursor.commandId, "remove");
  assert.equal(reacted.story.storyMinutes, 541);
  assert.equal(reacted.story.messageEvents.reactions.length, 1);
  const rejected = assert.rejects(play.flush(), /disk full/);
  fail.fail(new Error("disk full"));
  await rejected;
  expired();
  await play.retryAutosave();
  assert.deepEqual(storage.read("current"), reacted);

  const { play: resumed, time: timers } = await start();
  assert.deepEqual(resumed.getStory(), reacted.story);
  const profileWritesBeforeDeletion = storage.writes.filter(({ kind }) => kind === "profile").length;
  resumed.activate(group);
  await resumed.saveSlot("reacted");
  receive(resumed);
  await resumed.flush();
  assert.equal(storage.read("current").story.messageEvents.deletions.length, 1);
  assert.deepEqual(storage.read("profile").readMessageIds, ids(reacted.story));
  assert.equal(storage.writes.filter(({ kind }) => kind === "profile").length, profileWritesBeforeDeletion);
  await resumed.saveSlot("choice");
  assert.equal(resumed.selectChoice(resumed.getStory().cursor, "yes"), true);
  timers.tick();
  receive(resumed);
  receive(resumed);
  await resumed.flush();
  const before = resumed.getStory();
  const held = storage.hold("current");
  receive(resumed);
  const repeat = await held.started;
  assert.deepEqual(repeat.story.messageEvents, before.messageEvents);
  assert.equal(repeat.story.storyMinutes, before.storyMinutes + 3);
  assert.equal(repeat.story.cursor.commandId, "change");
  receive(resumed);
  const changed = resumed.getStory();
  held.finish();
  await resumed.flush();
  assert.deepEqual(storage.read("current").story, changed);
  assert.equal(changed.messageEvents.reactions[1].emoji, "👩🏽‍💻");
  receive(resumed);
  timers.tick();
  await resumed.flush();
  await resumed.saveSlot("photo");
  const [old] = timers.timers.keys();
  const delayed = storage.hold("current");
  receive(resumed);
  const removed = await delayed.started;
  assert.equal(removed.story.messageEvents.deletions.length, 2);
  assert.equal(removed.story.messages.at(-1).media_id, "park_view");
  const loading = resumed.loadSlot("photo");
  assert.equal(resumed.accelerate(resumed.getStory().cursor), false);
  delayed.finish();
  await loading;
  resumed.activate(group);
  old();
  assert.equal(resumed.getMessageAttachment("group", "view").id, "park_view");
  receive(resumed);
  await resumed.flush();
  await resumed.saveSlot("hidden");
  const { play: latest, time: lastClock } = await start();
  assert.deepEqual(latest.getStory(), removed.story);
  assert.equal(latest.isMessageRead("view"), true);
  latest.activate(group);
  const action = { chatId: "group", messageId: "view", contextToken: latest.getView().chatContextToken };
  const writes = storage.writes.length;
  const token = latest.openMetaViewer(action);
  assert.equal(latest.readMetaViewer(token).attachment.id, "park_view");
  assert.equal(latest.closeMetaViewer(token), true);
  assert.equal(latest.openMetaViewer(action), undefined);
  await latest.flush();
  assert.equal(storage.writes.length, writes);
  const viewer = latest.openMetaViewer({ ...action, contextToken: latest.getView().chatContextToken });
  await latest.loadSlot("reacted");
  assert.equal(latest.readMetaViewer(viewer), undefined);
  assert.equal(latest.closeMetaViewer(viewer), false);
  assert.deepEqual(latest.getStory(), reacted.story);
  assert.equal(latest.getChatHistory("group")[0].reactions[0].emoji, "👍🏽");
  await latest.loadSlot("hidden");
  latest.activate(group);
  assert.equal(latest.openMetaViewer(action), undefined);
  const stale = latest.openMetaViewer({ ...action, contextToken: latest.getView().chatContextToken });
  await latest.startNewStory();
  assert.equal(latest.readMetaViewer(stale), undefined);
  assert.deepEqual(latest.getStory().messageEvents, { deletions: [], reactions: [] });
  assert.deepEqual(opened(latest), ["park_view"]);
  assert.deepEqual(latest.getSettings(), settings);
  assert.deepEqual(storage.read("slot", "hidden").story, removed.story);
  await latest.loadSlot("choice");
  latest.activate(group);
  assert.equal(latest.selectChoice(latest.getStory().cursor, "no"), true);
  lastClock.tick();
  await latest.flush();
  const skipped = latest.getStory();
  const count = storage.writes.length;
  assert.deepEqual(skipped.visitedEpisodeIds, ["plan", "finish"]);
  assert.equal(skipped.messageEvents.deletions.length, 1);
  lastClock.tick(600);
  assert.equal(latest.getRejection(), "MESSAGE_NOT_DELIVERED");
  latest.activate(home);
  latest.activate(group);
  assert.equal(lastClock.timers.size, 0);
  assert.equal(latest.getStory(), skipped);
  await latest.flush();
  assert.equal(storage.writes.length, count);
});

test("meta access follows global blur and stays paused on reading changes", async () => {
  const { storage, start } = await sessionFixture((path, data) => {
    if (path === "plan.json") {
      data.commands[0].media_id = "private_view";
      data.commands[2].reveal_to_player = true;
      data.commands[3].options.pop();
    }
  }, eventsRoot);
  const { play, time } = await start();
  play.activate(group);
  receive(play);
  receive(play);
  receive(play);
  await play.flush();
  const writes = storage.writes.length;
  const action = () => ({ chatId: "group", messageId: "question", contextToken: play.getView().chatContextToken });
  play.activate(direct);
  assert.equal(play.openMetaViewer({ ...action(), chatId: "private" }), undefined);
  play.activate(group);
  const token = play.openMetaViewer(action());
  assert.equal(play.readMetaViewer(token).attachment.blur, true);
  play.setSettings(settings);
  assert.equal(play.readMetaViewer(token).attachment.blur, false);
  assert.equal(play.getView().context.screen, "blocked");
  assert.equal(time.timers.size, 0);
  assert.equal(play.getStory().cursor.commandId, "reply");
  assert.deepEqual(opened(play), []);
  await play.flush();
  assert.deepEqual(storage.writes.slice(writes).map(record => record.kind), ["profile"]);
  assert.equal(play.closeMetaViewer(token), true);
  time.tick();
  assert.equal(play.getStory().cursor.commandId, "route");
  await play.flush();
});

// PHO-124 — real controller/session integration, including stale work and the durable current save.
const rollbackToken = play => play.getView().chatContextToken;
function resumeAfterRollback(play) {
  const { rollback } = play.getView();
  assert.equal(rollback.paused, true);
  assert.equal(rollback.canResume, true);
  assert.equal(play.resumeRollback(rollback.resumeToken), true);
  assert.equal(play.getView().rollback.paused, false);
}

test("rollback rewinds a delivered attachment and cancels stale callbacks until an explicit resume", async () => {
  const storage = disk();
  const { play, time } = await session(storage);
  play.activate(park);
  assert.equal(play.getView().rollback.canStep, false);
  assert.equal(play.rewindStep(rollbackToken(play)), undefined);
  assert.equal(time.timers.size, 1, "unavailable point does not cancel the current wait");
  receive(play);
  const beforePhoto = play.getStory();
  const [oldIncoming] = time.timers.keys();
  const oldGesture = rollbackToken(play);
  receive(play);
  await play.saveSlot("after-photo");
  play.setSettings(settings);
  await play.flush();
  const slot = storage.read("slot", "after-photo");
  const profile = storage.read("profile");
  assert.deepEqual(opened(play), ["park_chat"]);
  assert.equal(play.isMessageRead("park_photo"), true);
  const before = storage.writes.length;
  assert.equal(play.rewindStep(rollbackToken(play)).chatId, "park_chat");
  assert.strictEqual(play.getStory(), beforePhoto);
  assert.equal(play.getView().rollback.paused, true);
  assert.equal(play.getView().accelerateRead, false);
  assert.equal(time.timers.size, 0);
  oldIncoming();
  assert.equal(play.accelerate(beforePhoto.cursor, oldGesture), false);
  assert.equal(play.accelerate(beforePhoto.cursor), false, "pause rejects manual direct delivery until resume");
  assert.equal(play.toggleReadAcceleration("park_chat"), false);
  time.tick(100000);
  play.activate(home); play.activate(park);
  assert.equal(time.timers.size, 0);
  assert.strictEqual(play.getStory(), beforePhoto);
  await play.flush();
  assert.deepEqual(storage.writes.slice(before).map(w => w.kind), ["current"]);
  assert.deepEqual(storage.read("current").story, beforePhoto);
  assert.deepEqual(storage.read("slot", "after-photo"), slot);
  assert.deepEqual(storage.read("profile"), profile);

  const oldResume = play.getView().rollback.resumeToken;
  resumeAfterRollback(play);
  assert.equal(time.timers.size, 1);
  assert.equal(play.resumeRollback(oldResume), false);
  oldIncoming();
  assert.strictEqual(play.getStory(), beforePhoto);
  receive(play);
  assert.deepEqual(ids(play.getStory()), ["greeting", "park_photo"]);
  assert.equal(play.getCollection().openedMediaIds.length, 1);
});

test("rollback to true choice restores previous chat and accepts an alternate route, ignoring old controls", async () => {
  const root = new URL("./fixtures/game-v1-transfers/", import.meta.url);
  const { storage, start } = await sessionFixture(undefined, root, root);
  const { play, time } = await start();
  const planning = { screen: "chat", chatId: "planning" }, walk = { screen: "chat", chatId: "walk" };
  play.activate(planning);
  const initial = play.getStory();
  const oldChoice = play.getView().choice;
  const oldContext = rollbackToken(play);
  assert.equal(play.selectChoice(oldChoice.cursor, "agree", oldContext), true);
  time.tick(); // branch into agreement
  time.tick(); // unlock walk
  assert.equal(play.getView().route.chat.id, "walk");
  play.activate(walk);
  receive(play); // delivered attachment
  const [oldControl] = time.timers.keys();
  assert.deepEqual(play.getStory().availableChatIds, ["planning", "walk"]);
  assert.ok(play.isMessageRead("park_photo"));
  await play.saveSlot("agreement");
  const slot = storage.read("slot", "agreement");
  const result = play.rewindChoice(rollbackToken(play));
  assert.deepEqual(result, planning);
  assert.strictEqual(play.getStory(), initial);
  assert.equal(play.getView().rollback.canChoice, false);
  assert.equal(play.getView().choice, undefined, "paused choice is not interactive until resume");
  oldControl();
  assert.equal(time.timers.size, 0);
  assert.equal(play.selectChoice(oldChoice.cursor, "agree", oldContext), false);
  resumeAfterRollback(play);
  assert.equal(play.selectChoice(oldChoice.cursor, "agree", oldContext), false, "old context rejected even at identical cursor");
  const { choice, chatContextToken } = play.getView();
  assert.equal(play.selectChoice(choice.cursor, "discuss", chatContextToken), true);
  time.tick(); time.tick(); receive(play);
  assert.deepEqual(ids(play.getStory()), ["discuss_reply", "discuss_plan"]);
  assert.deepEqual(play.getStory().availableChatIds, ["planning"]);
  assert.deepEqual(play.getStory().variables, initial.variables);
  assert.equal(play.isMessageRead("park_photo"), true);
  assert.equal(opened(play).includes("park"), true);
  await play.flush();
  assert.deepEqual(storage.read("slot", "agreement"), slot);
  assert.deepEqual(storage.read("current").story, play.getStory());
});

test("rollback cancels fast replay, resets on successful load/new story, and keeps history on failed load", async () => {
  const storage = disk();
  const { play, time } = await session(storage);
  await play.saveSlot("start");
  play.activate(park); receive(play); receive(play);
  await play.loadSlot("start");
  assert.equal(play.getView().rollback.canStep, false);
  play.activate(park);
  assert.equal(play.toggleReadAcceleration("park_chat"), true);
  time.tick(100); // greeting accelerated
  const [oldFast] = time.timers.keys();
  assert.equal(play.getView().accelerateRead, true);
  assert.ok(play.rewindStep(rollbackToken(play)));
  assert.equal(play.getView().accelerateRead, false);
  const pause = play.getView().rollback.resumeToken;
  await assert.rejects(play.loadSlot("missing"), /пуст/);
  assert.equal(play.getView().rollback.paused, true);
  oldFast(); time.tick(9999);
  assert.deepEqual(ids(play.getStory()), []);
  assert.equal(time.timers.size, 0);
  resumeAfterRollback(play);
  assert.equal(play.resumeRollback(pause), false);
  receive(play);
  assert.equal(play.getView().rollback.canStep, true);
  await play.startNewStory();
  play.activate(park);
  assert.equal(play.getView().rollback.canStep, false);
  assert.equal(play.getView().rollback.paused, false);
  assert.equal(time.timers.size, 1);
});

test("rollback during a current write preserves the newest restored save and retries failures safely", async () => {
  const storage = disk();
  const { play } = await session(storage);
  play.activate(park); receive(play);
  await play.flush();
  const early = play.getStory();
  await play.saveSlot("early");
  const slot = storage.read("slot", "early");
  const forward = storage.hold("current");
  receive(play);
  await forward.started;
  assert.ok(play.rewindStep(rollbackToken(play)));
  assert.strictEqual(play.getStory(), early);
  const rollbackWrite = storage.hold("current");
  const flushed = assert.rejects(play.flush(), /rollback write failed/);
  forward.finish();
  const attempted = await rollbackWrite.started;
  assert.deepEqual(attempted.story, early);
  rollbackWrite.fail(new Error("rollback write failed"));
  await flushed;
  assert.equal(play.getAutosaveStatus().status, "error");
  assert.ok(play.rewindStep(rollbackToken(play)));
  assert.deepEqual(ids(play.getStory()), []);
  const newest = play.getStory();
  await play.retryAutosave();
  assert.deepEqual(storage.read("current").story, newest);
  assert.equal(play.getAutosaveStatus().status, "saved");
  assert.deepEqual(storage.read("slot", "early"), slot);
  assert.ok(play.isMessageRead("park_photo"));
  assert.deepEqual(opened(play), ["park_chat"]);
  const { play: reopened } = await session(storage);
  assert.deepEqual(reopened.getStory(), newest);
  reopened.activate(park);
  assert.equal(reopened.getView().rollback.canStep, false);
  assert.deepEqual(opened(reopened), ["park_chat"]);
});

test("local social choices are undoable from the chat without rewinding global receipts", async () => {
  const root = new URL("./fixtures/game-v1-social/", import.meta.url);
  const { start } = await sessionFixture(undefined, root, fixture);
  const { play, time } = await start();
  play.activate({ screen: "messenger" }); time.tick(); // publish before first message
  play.activate(park); receive(play); // attachment
  for (let i = 0; i < 4; i++) time.tick(); // time, unlock, duplicates
  assert.equal(play.getStory().cursor.commandId, "reply");
  const social = { screen: "social", appId: "lantern" };
  play.activate(social);
  assert.equal(play.subscribeToSocialProfile({ appId: "lantern", profileId: "lantern_editor", contextToken: play.getView().socialContextToken }), true);
  play.activate({ ...social, postId: "notice" });
  const token = play.getView().socialContextToken;
  const action = { appId: "lantern", postId: "notice", contextToken: token };
  assert.equal(play.confirmSocialPostView(action), true);
  assert.equal(play.submitSocialComment({ ...action, optionId: "see_you" }).status, "applied");
  const previous = play.getStory();
  assert.equal(play.continueSocialCommentStory({ ...action, nodeId: "meeting", optionId: "park" }).status, "applied");
  play.activate(park);
  assert.ok(play.rewindChoice(rollbackToken(play)));
  assert.strictEqual(play.getStory(), previous);
  assert.ok(opened(play).includes("park"));
  assert.equal(play.getView().socialNotification, undefined);
  assert.equal(play.getView().rollback.paused, true);
  play.activate({ ...social, postId: "notice" });
  assert.equal(play.continueSocialCommentStory({ ...action, nodeId: "meeting", optionId: "bridge" }).status, "rejected");
  assert.equal(play.continueSocialCommentStory({ ...action, contextToken: play.getView().socialContextToken, nodeId: "meeting", optionId: "bridge" }).status, "applied");
  play.activate(park);
  assert.equal(play.getStory().social.commentStories[0].choices[0].optionId, "bridge");
  assert.equal(play.getView().rollback.paused, true);
  assert.equal(time.timers.size, 0);
});


test("theme survives slot load, new story, and restart without altering story", async () => {
  const storage = disk();
  const { play } = await session(storage);
  await play.saveSlot("before-theme");
  const initial = play.getStory();
  play.setSettings({ ...play.getSettings(), theme: "dark" });
  await play.flush();
  assert.equal(play.getStory(), initial);
  assert.equal(storage.read("profile").settings.theme, "dark");
  await play.loadSlot("before-theme");
  assert.equal(play.getSettings().theme, "dark");
  play.setSettings({ ...play.getSettings(), theme: "compact" });
  await play.startNewStory();
  await play.flush();
  assert.equal((await session(storage)).play.getSettings().theme, "compact");
});


test("text size persists across slot, new story, and restart independently of theme", async () => {
  const storage = disk();
  const { play } = await session(storage);
  await play.saveSlot("before-text-size");
  const initial = play.getStory();
  play.setSettings({ ...play.getSettings(), theme: "dark", fontSize: "large" });
  await play.flush();
  assert.equal(play.getStory(), initial);
  await play.loadSlot("before-text-size");
  assert.equal(play.getSettings().fontSize, "large");
  play.setSettings({ ...play.getSettings(), theme: "compact" });
  await play.startNewStory();
  await play.flush();
  assert.equal((await session(storage)).play.getSettings().fontSize, "large");
  assert.equal((await session(storage)).play.getSettings().theme, "compact");
});

test("home wallpaper persists per game, rejects locked images and does not change story or slots", async () => {
  const storage = disk();
  const { play } = await session(storage);
  assert.equal(play.setHomeWallpaper("park_chat"), false);
  assert.equal(play.setHomeWallpaper("https://example.test/photo"), false);
  await play.saveSlot("before");
  play.activate(park);
  receive(play); receive(play);
  const state = JSON.stringify(play.getStory());
  const slots = JSON.stringify(storage.read("slot", "before"));
  assert.equal(play.setHomeWallpaper("park_chat"), true);
  assert.equal(play.getHomeWallpaper().id, "park_chat");
  assert.equal(JSON.stringify(play.getStory()), state);
  await play.flush();
  assert.equal(storage.read("profile").settings.homeWallpaperId, "park_chat");
  assert.equal(JSON.stringify(storage.read("slot", "before")), slots);
  const reopened = (await session(storage)).play;
  assert.equal(reopened.getHomeWallpaper().id, "park_chat");
  await reopened.loadSlot("before");
  assert.equal(reopened.getHomeWallpaper().id, "park_chat", "collection remains available after loading old slot");
  assert.equal(reopened.setHomeWallpaper(), true);
  await reopened.flush();
  assert.equal(reopened.getHomeWallpaper(), undefined);
  assert.equal(storage.read("profile").settings.homeWallpaperId, undefined);
});

test("chat wallpapers are independent and only accessible chat IDs can be set", async () => {
  const storage = disk();
  const { play, time } = await session(storage);
  await play.saveSlot("before");
  play.activate(park);
  receive(play); receive(play);
  assert.equal(play.setChatWallpaper("aux", "park_chat"), false);
  assert.equal(play.setChatWallpaper("park_chat", "bridge"), false);
  assert.equal(play.setChatWallpaper("park_chat", "park_chat"), true);
  assert.equal(play.getChatWallpaper("park_chat").id, "park_chat");
  send(play); time.tick();
  assert.equal(play.setChatWallpaper("aux", "park_chat"), true);
  assert.equal(play.getChatWallpaper("aux").id, "park_chat");
  await play.flush();
  assert.deepEqual(storage.read("profile").settings.chatWallpaperIds, { aux: "park_chat", park_chat: "park_chat" });
  const reopened = (await session(storage)).play;
  assert.equal(reopened.getChatWallpaper("aux").id, "park_chat");
  assert.equal(reopened.setChatWallpaper("park_chat"), true);
  assert.equal(reopened.getChatWallpaper("park_chat"), undefined);
  assert.equal(reopened.getChatWallpaper("aux").id, "park_chat");
  await reopened.loadSlot("before");
  assert.equal(reopened.getChatWallpaper("aux"), undefined, "locked chat never reveals wallpaper");
  assert.equal(reopened.setChatWallpaper("aux", "park_chat"), false);
});
