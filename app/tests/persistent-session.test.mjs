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

async function loadFixture() {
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
function disk() {
  const files = new Map();
  const writes = [];
  const readErrors = new Map();
  const gates = [];
  let writing = false;
  const key = ({ gameId, kind, slotId }) => `${gameId}/${kind}${slotId === undefined ? "" : `/${slotId}`}`;
  return {
    files, writes, readErrors,
    read(kind, slotId) {
      const raw = files.get(key({ gameId: "media_fixture", kind, slotId }));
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
  const profile = storage.hold("profile");
  receive(play);
  assert.deepEqual(ids((await first.started).story), ["greeting"]);
  receive(play);
  play.setSettings(settings);
  let flushed = false;
  const waiting = play.flush().then(() => { flushed = true; });
  await Promise.resolve();
  assert.equal(flushed, false);
  assert.equal(play.getAutosaveStatus().status, "pending");
  assert.deepEqual(storage.writes.map(({ kind }) => kind), ["current"]);

  first.finish();
  assert.deepEqual((await profile.started).collection.openedMediaIds, ["park_chat"]);
  const failure = assert.rejects(waiting, /disk full/);
  profile.fail(new Error("disk full"));
  await failure;
  assert.equal(play.getAutosaveStatus().status, "error");
  assert.deepEqual(ids(storage.read("current").story), ["greeting"]);
  assert.equal(storage.read("profile"), undefined);
  send(play);
  const latestSettings = { ...settings, speed: 0.5 };
  play.setSettings(latestSettings);
  assert.equal(play.getAutosaveStatus().status, "error");

  const latestWrite = storage.hold("current");
  const retry = play.retryAutosave();
  assert.deepEqual(ids((await latestWrite.started).story), ["greeting", "park_photo", "reply_photo"]);
  assert.deepEqual(storage.read("profile").settings, latestSettings);
  assert.deepEqual(storage.read("profile").collection.openedMediaIds, ["park_chat"]);
  assert.equal(play.getAutosaveStatus().status, "pending");
  latestWrite.finish();
  await retry;
  assert.equal(play.getAutosaveStatus().status, "saved");
  assert.deepEqual(storage.read("current").story, play.getStory());
  assert.deepEqual(storage.writes.map(({ kind }) => kind), ["current", "profile", "profile", "current"]);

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
