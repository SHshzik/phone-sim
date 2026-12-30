import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { GamePackageError, loadGamePackage } from "../src/game-package.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { formatStoryDay } from "../src/story-calendar.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { advanceEpisode, createInitialStoryState, formatStoryMinutes, getNextStoryCommand, getStoryTime, selectChoice, stepStory } from "../src/story-execution.ts";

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

const roundTrip = (state) => JSON.parse(JSON.stringify(state));

test("runs time jumps on separate active ticks and preserves the following message delay", async () => {
  const { source, change, files } = await timedPackage();
  change("game.json", (manifest) => {
    manifest.start_time = "23:58";
    manifest.chapters.push({
      id: "after_jump",
      episodes: [{ id: "empty", file: "empty.json" }, { id: "finale", file: "finale.json" }],
    });
  });
  change(episodeFile, ({ commands }) => {
    commands[0].advance_minutes = 0;
    commands[1].advance_minutes = 3;
    commands[2].minutes = 2;
    commands.splice(3, 1, { id: "days_later", type: "advance_time", minutes: 2880 }, {
      ...commands[0], id: "follow_up", message_id: "follow_up", delay_ms: 800, advance_minutes: 1,
    });
  });
  files.set("empty.json", JSON.stringify({ id: "empty", commands: [] }));
  files.set("finale.json", JSON.stringify({
    id: "finale", commands: [{ id: "final_jump", type: "advance_time", minutes: 10 }],
  }));
  const game = await loadValidatedGamePackage(source);

  let state = createInitialStoryState(game);
  let now = 0;
  let commits = 0;
  const scheduled = new Map();
  const playback = createPhonePlayback(game, {
    now: () => now,
    schedule(delay, callback) {
      scheduled.set(callback, now + delay);
      return () => scheduled.delete(callback);
    },
    readStory: () => state,
    commitStory(next) { state = next; commits++; },
  });
  function tick() {
    assert.equal(scheduled.size, 1);
    const [[callback, due]] = scheduled;
    assert.ok(now >= due);
    scheduled.delete(callback);
    const previousCommits = commits;
    callback();
    assert.equal(commits, previousCommits + 1);
    return callback;
  }

  assert.deepEqual(getStoryTime(state), { day: 1, hhmm: "23:58" });
  playback.update({ screen: "home" }, 1, true);
  now += 60_000;
  assert.equal(scheduled.size, 0);
  assert.equal(state.storyMinutes, 1438);
  playback.update({ screen: "chat", chatId: "park_chat" }, 1, false);
  assert.deepEqual([...scheduled.values()], [now + 600]);
  assert.equal(playback.accelerate(state.cursor), true);
  assert.equal(state.messages[0].sentAtMinutes, 1438);
  const waiting = state;
  assert.equal(playback.selectChoice(waiting.cursor, "no"), false);
  assert.equal(state, waiting);
  assert.equal(scheduled.size, 0);

  assert.equal(playback.selectChoice(waiting.cursor, "yes"), true);
  const manual = roundTrip(state);
  playback.reset();
  state = roundTrip(waiting);
  playback.update({ screen: "chat", chatId: "park_chat" }, 1, true);
  tick();
  assert.deepEqual(state, manual);
  assert.equal(state.messages[1].sentAtMinutes, 1441);
  assert.equal(getNextStoryCommand(game, state).type, "advance_time");

  const beforeJump = roundTrip(state);
  const [cancelled] = scheduled.keys();
  playback.update({ screen: "home" }, 2, true);
  now += 60_000;
  assert.equal(scheduled.size, 0);
  cancelled();
  assert.deepEqual(state, beforeJump);
  assert.equal(playback.update({ screen: "chat", chatId: "another_chat" }, 2, true), false);
  assert.equal(scheduled.size, 0);
  assert.deepEqual(state, beforeJump);
  state = beforeJump;
  assert.equal(advanceEpisode(game, state, state.cursor.episodeId).reason, "EPISODE_NOT_COMPLETED");
  playback.update({ screen: "chat", chatId: "park_chat" }, 2, true);
  assert.equal(playback.accelerate(state.cursor), false);
  assert.equal(playback.send(state.cursor), false);
  assert.equal(playback.selectChoice(waiting.cursor, "yes"), false);
  cancelled();
  assert.equal(state, beforeJump);
  const executed = tick();
  assert.deepEqual(getStoryTime(state), { day: 2, hhmm: "00:03" });
  assert.equal(state.messages, beforeJump.messages);
  assert.deepEqual(stepStory(game, state, beforeJump.cursor), {
    status: "rejected", reason: "STALE_CURSOR", state,
  });
  const afterJump = roundTrip(state);
  state = afterJump;
  executed();
  assert.equal(state, afterJump);
  tick();
  assert.deepEqual(getStoryTime(state), { day: 4, hhmm: "00:03" });
  assert.deepEqual([...scheduled.values()], [now + 400]);
  now += 100;
  playback.update({ screen: "home" }, 1, true);
  now += 10_000;
  assert.equal(state.storyMinutes, 4323);
  assert.equal(state.messages.length, 2);
  assert.equal(scheduled.size, 0);
  playback.update({ screen: "chat", chatId: "park_chat" }, 1, true);
  assert.deepEqual([...scheduled.values()], [now + 300]);
  now += 300;
  tick();
  assert.equal(state.messages[2].sentAtMinutes, 4324);
  assert.deepEqual(roundTrip(state).messages.map(({ sentAtMinutes }) =>
    formatStoryDay(game.manifest.start_date, formatStoryMinutes(sentAtMinutes).day)),
  ["28.02.2024", "29.02.2024", "02.03.2024"]);
  assert.deepEqual(state.messages.slice(0, 2), beforeJump.messages);
  assert.equal(state.status, "episode-completed");
  tick();
  assert.equal(state.cursor.episodeId, "empty");
  assert.equal(state.storyMinutes, 4324);
  state = roundTrip(state);
  tick();
  assert.equal(state.cursor.episodeId, "finale");
  assert.equal(state.storyMinutes, 4324);
  tick();
  assert.equal(state.status, "episode-completed");
  assert.equal(state.storyMinutes, 4334);
  tick();
  assert.equal(state.status, "story-completed");
  assert.equal(state.storyMinutes, 4334);
  assert.equal(scheduled.size, 0);
});

for (const type of ["advance_time", "message", "choice"]) {
  test(`rejects overflow atomically for ${type}`, async () => {
    const { source, change } = await memoryPackage();
    change("game.json", (manifest) => { manifest.start_time = "00:00"; });
    change(episodeFile, ({ commands }) => {
      const overflowing = type === "choice" ? { ...timedChoice, advance_minutes: 1 }
        : type === "message" ? { ...commands[0], advance_minutes: 1 }
        : timeJump;
      commands.splice(0, commands.length,
        { id: "max_time", type: "advance_time", minutes: Number.MAX_SAFE_INTEGER }, overflowing);
    });
    const game = await loadValidatedGamePackage(source);
    const initial = createInitialStoryState(game);
    const max = stepStory(game, initial, initial.cursor);
    assert.equal(max.status, "applied");
    assert.equal(max.state.storyMinutes, Number.MAX_SAFE_INTEGER);
    const state = Object.freeze(roundTrip(max.state));
    const result = type === "choice" ? selectChoice(game, state, state.cursor, "yes")
      : stepStory(game, state, state.cursor);
    assert.deepEqual(result, { status: "rejected", reason: "TIME_OVERFLOW", state });
    assert.equal(result.state, state);
  });
}

test("rejects inconsistent story minutes, message content and timestamps in restored state", async () => {
  const { source } = await timedPackage();
  const game = await loadValidatedGamePackage(source);
  const initial = createInitialStoryState(game);
  const first = stepStory(game, initial, initial.cursor).state;
  const choice = selectChoice(game, first, first.cursor, "yes").state;
  const afterJump = stepStory(game, choice, choice.cursor).state;
  for (const corrupt of [
    (state) => { state.storyMinutes--; },
    (state) => { state.messages[0].sentAtMinutes++; },
    (state) => { state.messages[1].sentAtMinutes++; },
    (state) => { state.messages[0].message_id = state.messages[1].message_id; },
    (state) => { state.messages.push(state.messages[0]); },
  ]) {
    const invalid = roundTrip(afterJump);
    corrupt(invalid);
    const result = stepStory(game, invalid, invalid.cursor);
    assert.deepEqual(result, { status: "rejected", reason: "INVALID_CURSOR", state: invalid });
    assert.equal(result.state, invalid);
  }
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

test("validates the optional Gregorian start date before loading registries", async () => {
  const { source, change } = await memoryPackage();
  for (const value of ["0000-01-01", "1900-02-29", "2026-02-29", "2026-04-31", "2026-13-01",
    "2026-01-00", "2026-1-01", "2026-01-01\n", "2026-01-01T00:00:00Z", 20260101, null]) {
    change("game.json", (manifest) => { manifest.start_date = value; });
    await expectDiagnostic(source, "INVALID_STRUCTURE", "game.json", "/start_date");
  }
  for (const value of ["0001-01-01", "2000-02-29", "2026-12-31", "9999-12-31"]) {
    change("game.json", (manifest) => { manifest.start_date = value; });
    assert.equal((await loadGamePackage(source)).manifest.start_date, value);
  }
  change("game.json", (manifest) => { delete manifest.start_date; });
  assert.equal((await loadGamePackage(source)).manifest.start_date, undefined);
});

test("formats the calendar day relative to the author's date and accepts a locale", () => {
  assert.equal(formatStoryDay(undefined, 2), "День 2");
  assert.equal(formatStoryDay("0001-01-01", 1), "01.01.0001");
  assert.equal(formatStoryDay("2026-12-29", 2), "30.12.2026");
  assert.equal(formatStoryDay("2026-12-29", 5), "02.01.2027");
  assert.equal(formatStoryDay("2026-12-29", 5, "en-US"), "01/02/2027");
  assert.equal(formatStoryDay("2000-02-29", 146_098), "29.02.2400");
  assert.equal(formatStoryDay("9999-12-31", 2), "01.01.10000");
  assert.match(formatStoryDay("2024-02-28", formatStoryMinutes(Number.MAX_SAFE_INTEGER).day),
    /^\d{2}\.\d{2}\.\d{11}$/);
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
    variables: [],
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
