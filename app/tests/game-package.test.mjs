import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { GamePackageError, loadGamePackage } from "../src/game-package.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { advanceEpisode, createInitialStoryState, getNextStoryCommand, stepStory } from "../src/story-execution.ts";

const fixtureRoot = fileURLToPath(new URL("./fixtures/game-v1/", import.meta.url));
const episodeFile = "chapters/chapter_01/introduction.json";
const expectedFiles = ["game.json", "characters.json", "chats.json", episodeFile];

async function readFixture(path) {
  return readFile(join(fixtureRoot, path), "utf8");
}

function trackedSource(readText) {
  const reads = [];
  return {
    reads,
    async readText(path) {
      reads.push(path);
      return readText(path);
    },
  };
}

async function memoryPackage() {
  const files = new Map();
  for (const path of expectedFiles) files.set(path, await readFixture(path));

  const source = trackedSource((path) => {
    if (!files.has(path)) throw new Error("Missing file");
    return files.get(path);
  });

  function change(path, edit) {
    const data = JSON.parse(files.get(path));
    edit(data);
    files.set(path, JSON.stringify(data));
  }

  return { files, source, change };
}

async function expectDiagnostic(source, code, file, fieldPath) {
  await assert.rejects(loadGamePackage(source), (error) => {
    assert.ok(error instanceof GamePackageError);
    assert.deepEqual({ code: error.code, file: error.file, fieldPath: error.fieldPath }, { code, file, fieldPath });
    assert.ok(error.message.startsWith(file));
    return true;
  });
}

const timeJump = { id: "after_midnight", type: "advance_time", minutes: 15 };
const timedChoice = {
  id: "reply",
  type: "choice",
  chat_id: "park_chat",
  advance_minutes: 0,
  options: [{ id: "yes", message_id: "reply_yes", text: "Да." }],
};

async function timedPackage() {
  const fixture = await memoryPackage();
  fixture.change("game.json", (manifest) => { manifest.start_time = "23:55"; });
  fixture.change(episodeFile, ({ commands }) => {
    commands[0].advance_minutes = 2;
    commands.splice(1, 0, timedChoice, timeJump);
  });
  return fixture;
}

test("loads a package with a midnight jump and stops phone playback on that command", async () => {
  const { source } = await timedPackage();
  const game = await loadValidatedGamePackage(source);
  assert.equal(game.manifest.start_time, "23:55");
  const { commands } = game.chapters[0].episodes[0];
  assert.equal(commands[0].advance_minutes, 2);
  assert.deepEqual(commands[1], timedChoice);
  assert.deepEqual(commands[2], timeJump);

  let state = createInitialStoryState(game);
  const scheduled = new Set();
  let scheduleCount = 0;
  const playback = createPhonePlayback(game, {
    now: () => 0,
    schedule(_delay, callback) {
      scheduleCount++;
      scheduled.add(callback);
      return () => scheduled.delete(callback);
    },
    readStory: () => state,
    commitStory(next) { state = next; },
  });

  playback.update("park_chat", 1, true);
  assert.equal(playback.accelerate(state.cursor), true);
  assert.equal(playback.selectChoice(state.cursor, "yes"), true);
  assert.equal(scheduleCount, 2); // Incoming message and single-option auto-reply.
  assert.equal(scheduled.size, 0);
  assert.deepEqual(state.messages, [
    { message_id: "park_invitation", chat_id: "park_chat", sender_id: "mira", text: commands[0].text },
    { message_id: "reply_yes", chat_id: "park_chat", sender_id: "player", text: "Да." },
  ]);
  assert.deepEqual(getNextStoryCommand(game, state), timeJump);

  const blockedState = state;
  assert.deepEqual(stepStory(game, state, state.cursor), {
    status: "rejected", reason: "UNSUPPORTED_COMMAND", state: blockedState,
  });
  assert.equal(advanceEpisode(game, state, state.cursor.episodeId).reason, "EPISODE_NOT_COMPLETED");
  playback.update(null, 1, true);
  playback.update("park_chat", 2, true);
  assert.equal(playback.accelerate(state.cursor), false);
  assert.equal(playback.send(state.cursor), false);
  assert.equal(playback.selectChoice(state.cursor, "yes"), false);
  assert.equal(scheduleCount, 2);
  assert.equal(scheduled.size, 0);
  assert.equal(state, blockedState);
});

test("validates the boundary values of the v1 time fields", async () => {
  const { source, change } = await timedPackage();
  for (const startTime of ["00:00", "23:59"]) {
    change("game.json", (manifest) => { manifest.start_time = startTime; });
    change(episodeFile, ({ commands }) => {
      commands[0].advance_minutes = Number.MAX_SAFE_INTEGER;
      commands[1].advance_minutes = Number.MAX_SAFE_INTEGER;
      commands[2].minutes = startTime === "00:00" ? 1 : Number.MAX_SAFE_INTEGER;
    });
    await loadValidatedGamePackage(source);
  }
});

test("reports the exact manifest field for invalid start times", async () => {
  const { source, change } = await timedPackage();
  for (const value of ["24:00", "09:60", "9:00", "09:00:00", " 09:00", "09:00\n", 900, null]) {
    change("game.json", (manifest) => { manifest.start_time = value; });
    await expectDiagnostic(source, "INVALID_STRUCTURE", "game.json", "/start_time");
  }
});

test("reports the exact command field for invalid minute counts", async () => {
  for (const [index, field] of [[0, "advance_minutes"], [1, "advance_minutes"], [2, "minutes"]]) {
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "15", null]) {
      const { source, change } = await timedPackage();
      change(episodeFile, ({ commands }) => { commands[index][field] = value; });
      await expectDiagnostic(source, "INVALID_STRUCTURE", episodeFile, `/commands/${index}/${field}`);
    }
  }
  const { source, change } = await timedPackage();
  change(episodeFile, ({ commands }) => { commands[2].minutes = 0; });
  await expectDiagnostic(source, "INVALID_STRUCTURE", episodeFile, "/commands/2/minutes");
});

test("enforces required fields and rejects extra fields on time commands and choice options", async () => {
  for (const field of ["id", "type", "minutes"]) {
    const { source, change } = await timedPackage();
    change(episodeFile, ({ commands }) => { delete commands[2][field]; });
    await expectDiagnostic(source, "INVALID_STRUCTURE", episodeFile, `/commands/2/${field}`);
  }
  for (const [field, value] of [["chat_id", "park_chat"], ["message_id", "jump"], ["delay_ms", 100], ["code", ""]]) {
    const { source, change } = await timedPackage();
    change(episodeFile, ({ commands }) => { commands[2][field] = value; });
    await expectDiagnostic(source, "INVALID_STRUCTURE", episodeFile, `/commands/2/${field}`);
  }
  const { source, change } = await timedPackage();
  change(episodeFile, ({ commands }) => { commands[1].options[0].advance_minutes = 1; });
  await expectDiagnostic(source, "INVALID_STRUCTURE", episodeFile, "/commands/1/options/0/advance_minutes");
});

test("checks advance_time IDs in the same scope as message and choice IDs", async () => {
  const { source, change } = await timedPackage();
  change(episodeFile, ({ commands }) => { commands[2].id = commands[0].id; });
  await assert.rejects(loadValidatedGamePackage(source), ({ code, errors }) => {
    assert.equal(code, "INVALID_SEMANTICS");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "DUPLICATE_ID");
    assert.equal(errors[0].file, episodeFile);
    assert.equal(errors[0].fieldPath, "/commands/2/id");
    return true;
  });
});

test("loads all files of the existing v1 fixture in order", async () => {
  const source = trackedSource(readFixture);
  const loaded = await loadGamePackage(source);
  assert.deepEqual(source.reads, expectedFiles);
  assert.deepEqual(loaded, {
    manifest: JSON.parse(await readFixture("game.json")),
    characters: JSON.parse(await readFixture("characters.json")),
    chats: JSON.parse(await readFixture("chats.json")),
    chapters: [{ id: "chapter_01", episodes: [JSON.parse(await readFixture(episodeFile))] }],
  });
  assert.equal(loaded.characters.length, 2);
  assert.equal(loaded.chats.length, 1);
  assert.equal(loaded.chapters[0].episodes[0].commands.length, 2);
});

test("loads manifest paths across chapters and preserves arrays, including duplicate IDs", async () => {
  const { files, source, change } = await memoryPackage();
  files.set("registries/people.json", files.get("characters.json"));
  files.delete("characters.json");
  files.set("registries/inbox.json", files.get("chats.json"));
  files.delete("chats.json");
  files.set("chapters/z.json", JSON.stringify({ id: "z", commands: [] }));
  files.set("chapters/a.json", JSON.stringify({ id: "a", commands: [] }));

  change(episodeFile, (episode) => {
    episode.commands.reverse();
    episode.commands[1].id = episode.commands[0].id;
  });
  change("game.json", (manifest) => {
    manifest.files = { characters: "registries/people.json", chats: "registries/inbox.json" };
    manifest.chapters[0].id = "z_chapter";
    manifest.chapters[0].episodes.unshift({ id: "z", file: "chapters/z.json" });
    manifest.chapters.push({ id: "a_chapter", episodes: [{ id: "z", file: "chapters/a.json" }] });
    manifest.start_episode_id = "unresolved";
  });

  const loaded = await loadGamePackage(source);
  assert.deepEqual(source.reads, [
    "game.json", "registries/people.json", "registries/inbox.json", "chapters/z.json", episodeFile, "chapters/a.json",
  ]);
  assert.deepEqual(loaded.chapters.map(({ id }) => id), ["z_chapter", "a_chapter"]);
  assert.deepEqual(loaded.manifest.chapters[1].episodes, [{ id: "z", file: "chapters/a.json" }]);
  assert.deepEqual(loaded.chapters.map(({ episodes }) => episodes.map(({ id }) => id)), [["z", "introduction"], ["a"]]);
  const { commands } = loaded.chapters[0].episodes[1];
  assert.deepEqual(commands.map(({ message_id }) => message_id), ["park_confirmation", "park_invitation"]);
  assert.equal(commands[0].id, commands[1].id);
});

test("identifies malformed JSON in a referenced file", async () => {
  const { files, source } = await memoryPackage();
  files.set(episodeFile, "{");
  await expectDiagnostic(source, "INVALID_JSON", episodeFile);
});

test("identifies a missing referenced file", async () => {
  const { files, source } = await memoryPackage();
  files.delete("chats.json");
  await expectDiagnostic(source, "FILE_UNREADABLE", "chats.json");
});

test("identifies an unsupported format before attempting to open referenced files", async () => {
  const { files, source } = await memoryPackage();
  files.set("game.json", '{"format_version":2}');
  await expectDiagnostic(source, "UNSUPPORTED_VERSION", "game.json", "/format_version");
  assert.deepEqual(source.reads, ["game.json"]);
});

test("identifies a malformed format version as a structural error", async () => {
  const { source, change } = await memoryPackage();
  change("game.json", (manifest) => { manifest.format_version = "1"; });
  await expectDiagnostic(source, "INVALID_STRUCTURE", "game.json", "/format_version");
});

test("reports the exact pointer for a missing required field", async () => {
  const { source, change } = await memoryPackage();
  change(episodeFile, (episode) => { delete episode.commands[0].message_id; });
  await expectDiagnostic(source, "INVALID_STRUCTURE", episodeFile, "/commands/0/message_id");
});

test("validates both character and chat registries", async () => {
  const characters = await memoryPackage();
  characters.change("characters.json", (data) => { data[0].display_name = false; });
  await expectDiagnostic(characters.source, "INVALID_STRUCTURE", "characters.json", "/0/display_name");

  const chats = await memoryPackage();
  chats.change("chats.json", (data) => { data[0].member_ids[1] = 9; });
  await expectDiagnostic(chats.source, "INVALID_STRUCTURE", "chats.json", "/0/member_ids/1");
});

for (const path of [
  "../outside.json",
  "chapters/../introduction.json",
  "/characters.json",
  "https://example.org/characters.json",
  "C:/characters.json",
  "registries\\characters.json",
  "registries/char\0acters.json",
  "registries//characters.json",
  "./characters.json",
  "characters.json/",
  "",
]) {
  test(`rejects path ${JSON.stringify(path)} before reading referenced files`, async () => {
    const { source, change } = await memoryPackage();
    change("game.json", (manifest) => { manifest.files.characters = path; });
    await expectDiagnostic(source, "INVALID_PATH", "game.json", "/files/characters");
    assert.deepEqual(source.reads, ["game.json"]);
  });
}

test("checks every episode path before reading either registry", async () => {
  const { source, change } = await memoryPackage();
  change("game.json", (manifest) => {
    manifest.chapters.push({ id: "extra", episodes: [{ id: "other", file: "../../outside.json" }] });
  });
  await expectDiagnostic(source, "INVALID_PATH", "game.json", "/chapters/1/episodes/0/file");
  assert.deepEqual(source.reads, ["game.json"]);
});
