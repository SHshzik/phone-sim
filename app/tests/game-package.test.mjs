import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { GamePackageError, loadGamePackage } from "../src/game-package.ts";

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
