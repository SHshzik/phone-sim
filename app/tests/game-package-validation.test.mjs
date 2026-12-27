import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { GamePackageError, loadGamePackage } from "../src/game-package.ts";
import {
  GamePackageValidationError,
  loadValidatedGamePackage,
  validateGamePackage,
} from "../src/game-package-validation.ts";

const root = fileURLToPath(new URL("./fixtures/game-v1/", import.meta.url));
const firstEpisodeFile = "chapters/chapter_01/introduction.json";
const secondEpisodeFile = "chapters/other.json";
const fixture = { readText: (path) => readFile(join(root, path), "utf8") };

function addEpisode(game, chapterId, episode) {
  game.manifest.chapters.push({
    id: chapterId,
    episodes: [{ id: episode.id, file: secondEpisodeFile }],
  });
  game.chapters.push({ id: chapterId, episodes: [episode] });
}

function diagnostics(errors) {
  return errors.map(({ code, file, fieldPath }) => [code, file, fieldPath]);
}

function freezeData(data) {
  if (data !== null && typeof data === "object") {
    Object.values(data).forEach(freezeData);
    Object.freeze(data);
  }
  return data;
}

test("loads and validates the existing fixture through both public stages", async () => {
  const structural = await loadGamePackage(fixture);
  assert.deepEqual(validateGamePackage(structural), []);
  assert.deepEqual(await loadValidatedGamePackage(fixture), structural);
});

test("accepts independent ID namespaces and command IDs repeated across episodes", async () => {
  const game = await loadGamePackage(fixture);
  const firstCommand = game.chapters[0].episodes[0].commands[0];
  const sharedId = game.manifest.player_character_id;
  game.chats[0].id = sharedId;
  game.chapters[0].episodes[0].commands.forEach((command) => { command.chat_id = sharedId; });
  firstCommand.id = sharedId;
  firstCommand.message_id = sharedId;
  addEpisode(game, sharedId, {
    id: sharedId,
    commands: [{ ...firstCommand, message_id: "second_message" }],
  });

  const original = structuredClone(game);
  assert.deepEqual(validateGamePackage(freezeData(game)), []);
  assert.deepEqual(game, original);
});

test("reports every duplicate against its first declaration, including message IDs across episodes", async () => {
  const game = await loadGamePackage(fixture);
  const charactersFile = "registries/people.json";
  game.manifest.files.characters = charactersFile;
  game.characters.push({ ...game.characters[0] });
  game.chats[0].member_ids.push(game.chats[0].member_ids[0]);
  game.chats.push({ ...game.chats[0], member_ids: [] });

  const episode = game.chapters[0].episodes[0];
  const firstCommand = episode.commands[0];
  episode.commands.push({ ...firstCommand, message_id: "new_message" });
  addEpisode(game, game.chapters[0].id, { id: episode.id, commands: [{ ...firstCommand }] });

  const original = structuredClone(game);
  const errors = validateGamePackage(freezeData(game));
  assert.deepEqual(diagnostics(errors), [
    ["DUPLICATE_ID", charactersFile, "/2/id"],
    ["DUPLICATE_CHAT_MEMBER", "chats.json", "/0/member_ids/2"],
    ["DUPLICATE_ID", "chats.json", "/1/id"],
    ["DUPLICATE_ID", firstEpisodeFile, "/commands/2/id"],
    ["DUPLICATE_ID", "game.json", "/chapters/1/id"],
    ["DUPLICATE_ID", "game.json", "/chapters/1/episodes/0/id"],
    ["DUPLICATE_ID", secondEpisodeFile, "/commands/0/message_id"],
  ]);
  assert.deepEqual(diagnostics(validateGamePackage(game)), diagnostics(errors));
  assert.deepEqual(game, original);

  const firstDeclarations = [
    ["player", `${charactersFile}#/0/id`],
    ["player", "chats.json#/0/member_ids/0"],
    ["park_chat", "chats.json#/0/id"],
    [firstCommand.id, `${firstEpisodeFile}#/commands/0/id`],
    ["chapter_01", "game.json#/chapters/0/id"],
    [episode.id, "game.json#/chapters/0/episodes/0/id"],
    [firstCommand.message_id, `${firstEpisodeFile}#/commands/0/message_id`],
  ];
  errors.forEach((error, index) => {
    const [id, location] = firstDeclarations[index];
    assert.ok(error.message.includes(`«${id}»`));
    assert.ok(error.message.includes(location));
  });
});

test("accumulates broken references and mismatches without cascading membership checks", async () => {
  const game = await loadGamePackage(fixture);
  game.manifest.player_character_id = "missing_player";
  game.manifest.start_episode_id = "wrong_episode";
  game.chats[0].member_ids = ["unknown_member"];
  const episode = game.chapters[0].episodes[0];
  episode.id = "wrong_episode";
  episode.commands[0].chat_id = "missing_chat";
  episode.commands[0].sender_id = "missing_sender";

  const errors = validateGamePackage(game);
  assert.deepEqual(diagnostics(errors), [
    ["UNKNOWN_CHARACTER", "game.json", "/player_character_id"],
    ["UNKNOWN_CHARACTER", "chats.json", "/0/member_ids/0"],
    ["EPISODE_ID_MISMATCH", firstEpisodeFile, "/id"],
    ["UNKNOWN_CHAT", firstEpisodeFile, "/commands/0/chat_id"],
    ["UNKNOWN_CHARACTER", firstEpisodeFile, "/commands/0/sender_id"],
    ["SENDER_NOT_CHAT_MEMBER", firstEpisodeFile, "/commands/1/sender_id"],
    ["UNKNOWN_EPISODE", "game.json", "/start_episode_id"],
  ]);
  const ids = ["missing_player", "unknown_member", "wrong_episode", "missing_chat", "missing_sender", "player", "wrong_episode"];
  errors.forEach((error, index) => assert.ok(error.message.includes(`«${ids[index]}»`)));
  assert.ok(errors[2].message.includes("«introduction»"));
  assert.ok(errors[5].message.includes("«park_chat»"));
});

test("rejects the combined load with all semantic diagnostics and preserves structural errors", async () => {
  const invalidReferences = {
    async readText(path) {
      const original = await fixture.readText(path);
      if (path !== "game.json") return original;
      const manifest = JSON.parse(original);
      manifest.player_character_id = "missing_player";
      manifest.start_episode_id = "missing_start";
      return JSON.stringify(manifest);
    },
  };
  await assert.rejects(loadValidatedGamePackage(invalidReferences), (error) => {
    assert.ok(error instanceof GamePackageValidationError);
    assert.equal(error.code, "INVALID_SEMANTICS");
    assert.deepEqual(diagnostics(error.errors), [
      ["UNKNOWN_CHARACTER", "game.json", "/player_character_id"],
      ["UNKNOWN_EPISODE", "game.json", "/start_episode_id"],
    ]);
    return true;
  });

  const invalidStructure = { readText: async () => "{" };
  await assert.rejects(loadValidatedGamePackage(invalidStructure), (error) => {
    assert.ok(error instanceof GamePackageError);
    assert.equal(error.code, "INVALID_JSON");
    assert.equal(error.file, "game.json");
    return true;
  });
});
