import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createMessageScheduler } from "../src/message-scheduler.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createInitialStoryState, stepStory } from "../src/story-execution.ts";

const registry = "media.json";
const episode = "attachments.json";

function fixture(editFile, edit) {
  const reads = [];
  return {
    reads,
    async readText(path) {
      reads.push(path);
      const data = await readFile(new URL(`./fixtures/game-v1-media/${path}`, import.meta.url), "utf8");
      if (path !== editFile) return data;
      const parsed = JSON.parse(data);
      edit(parsed);
      return JSON.stringify(parsed);
    },
  };
}

test("loads media through the JSON pipeline with stable order and defaults", async () => {
  const source = fixture();
  const game = await loadValidatedGamePackage(source);
  assert.deepEqual(source.reads, ["game.json", "characters.json", "chats.json", registry, episode]);
  assert.deepEqual(game.media.map(({ id }) => id), ["park_chat", "clouds", "bridge", "bench", "fountain"]);
  assert.deepEqual(game.media.map(({ collectible, nsfw }) => [collectible, nsfw]),
    [[true, false], [false, false], [true, false], [true, false], [true, false]]);
  assert.equal(game.media[0].gallery_group, "Прогулка");
  assert.equal(game.media[1].gallery_group, undefined);

  const [, incoming, outgoing, gif] = game.chapters[0].episodes[0].commands;
  assert.equal(incoming.media_id, outgoing.media_id);
  assert.equal(Object.hasOwn(incoming, "text"), false);
  assert.equal(outgoing.text, "Сделала закладку.");
  assert.equal(gif.media_id, "fountain");
});

async function rejectsWith(source, code, file, fieldPath) {
  await assert.rejects(loadValidatedGamePackage(source), (error) => {
    const [diagnostic] = error.errors ?? [error];
    assert.deepEqual(
      { code: diagnostic.code, file: diagnostic.file, fieldPath: diagnostic.fieldPath },
      { code, file, fieldPath },
    );
    return true;
  });
}

test("rejects unknown and duplicate media IDs with their own JSON pointers", async () => {
  await rejectsWith(fixture(episode, ({ commands }) => { commands[1].media_id = "missing"; }),
    "UNKNOWN_MEDIA", episode, "/commands/1/media_id");
  const noRegistry = fixture("game.json", ({ files }) => { delete files.media; });
  await rejectsWith(noRegistry, "UNKNOWN_MEDIA", episode, "/commands/1/media_id");
  assert.ok(!noRegistry.reads.includes(registry));
  await rejectsWith(fixture(registry, (entries) => { entries[1].id = entries[0].id; }),
    "DUPLICATE_ID", registry, "/1/id");
});

test("rejects unsafe registry and resource paths without reading any binary", async () => {
  for (const path of ["/photo.png", "../photo.png", "media/../photo.png", "./photo.png", "media//photo.png",
    "C:\\photo.png", "media\\photo.png", "//host/photo.png", "https://host/photo.png", "data:image/png;base64,abc",
    "photo.png?size=2", "photo.png#preview", "%2e%2e/photo.png", "media/a\n.png"]) {
    const manifest = fixture("game.json", ({ files }) => { files.media = path; });
    await rejectsWith(manifest, "INVALID_PATH", "game.json", "/files/media");
    assert.deepEqual(manifest.reads, ["game.json"]);
    const resource = fixture(registry, (entries) => { entries[0].path = path; });
    await rejectsWith(resource, "INVALID_PATH", registry, "/0/path");
    assert.equal(resource.reads.at(-1), registry);
  }
  await rejectsWith(fixture("game.json", ({ files }) => { files.media = "missing.json"; }),
    "FILE_UNREADABLE", "missing.json", undefined);
});

test("rejects invalid media entries and incompatible extensions", async () => {
  for (const [field, value] of [
    ["id", "Invalid"], ["kind", "video"], ["path", 1], ["collectible", "true"],
    ["nsfw", null], ["gallery_group", ""], ["gallery_group", " \t"], ["url", "x"],
  ]) {
    await rejectsWith(fixture(registry, (entries) => { entries[0][field] = value; }),
      "INVALID_STRUCTURE", registry, `/0/${field}`);
  }
  for (const field of ["id", "kind", "path"]) {
    await rejectsWith(fixture(registry, (entries) => { delete entries[0][field]; }),
      "INVALID_STRUCTURE", registry, `/0/${field}`);
  }
  for (const [kind, path] of [["image", "x.gif"], ["gif", "x.png"], ["image", "x.svg"],
    ["image", "x.html"], ["image", "x.mp4"], ["image", "x.mp3"], ["image", "x"]]) {
    const source = fixture(registry, (entries) => { Object.assign(entries[0], { kind, path }); });
    await rejectsWith(source, "INVALID_MEDIA_EXTENSION", registry, "/0/path");
  }
});

test("validates attachment messages without weakening prior field and sender checks", async () => {
  for (const [field, value] of [["text", ""], ["text", " \n"], ["text", null], ["media_id", ["park_chat"]],
    ["media_id", "data:image/png"], ["delay_ms", -1], ["advance_minutes", -1]]) {
    await rejectsWith(fixture(episode, ({ commands }) => { commands[1][field] = value; }),
      "INVALID_STRUCTURE", episode, `/commands/1/${field}`);
  }
  for (const field of ["id", "message_id", "chat_id", "sender_id"]) {
    await rejectsWith(fixture(episode, ({ commands }) => { delete commands[1][field]; }),
      "INVALID_STRUCTURE", episode, `/commands/1/${field}`);
  }
  for (const [field, code] of [["chat_id", "UNKNOWN_CHAT"], ["sender_id", "UNKNOWN_CHARACTER"]]) {
    await rejectsWith(fixture(episode, ({ commands }) => { commands[1][field] = "unknown"; }),
      code, episode, `/commands/1/${field}`);
  }
  await rejectsWith(fixture(episode, ({ commands }) => { delete commands[1].media_id; }),
    "INVALID_STRUCTURE", episode, "/commands/1/text");
  await rejectsWith(fixture(episode, ({ commands }) => {
    commands[1] = {
      id: "reply", type: "choice", chat_id: "park_chat",
      options: [{ id: "yes", message_id: "yes", text: "Да.", media_id: "park_chat" }],
    };
  }), "INVALID_STRUCTURE", episode, "/commands/1/options/0/media_id");
});

for (const [mode, index] of [["incoming media-only", 1], ["outgoing captioned media", 2]]) {
  test(`stops at ${mode} in the executor, scheduler and phone playback`, async () => {
    const game = await loadValidatedGamePackage(fixture(episode, ({ commands }) => {
      commands.splice(1, index - 1);
    }));
    const initial = createInitialStoryState(game);
    const textStep = stepStory(game, initial, initial.cursor);
    assert.equal(textStep.status, "applied");
    const state = textStep.state;
    const rejected = stepStory(game, state, state.cursor);
    assert.deepEqual(rejected, { status: "rejected", reason: "UNSUPPORTED_ATTACHMENT", state });
    assert.equal(rejected.state, state);

    const options = {
      now: () => 0,
      readStory: () => state,
      schedule() { assert.fail("Attachment queued a timer"); },
      commitStory() { assert.fail("Attachment changed story state"); },
    };
    const scheduler = createMessageScheduler(game, options);
    scheduler.update("park_chat", 2, { autoReplies: true });
    assert.equal(scheduler.accelerate(state.cursor), false);
    assert.equal(scheduler.send(state.cursor), false);
    scheduler.reset();

    const playback = createPhonePlayback(game, options);
    assert.equal(playback.update({ screen: "chat", chatId: "park_chat" }, 2, true), true);
    assert.deepEqual(playback.getView().route, { status: "blocked", reason: "UNSUPPORTED_ATTACHMENT" });
    assert.equal(playback.accelerate(state.cursor), false);
    assert.equal(playback.send(state.cursor), false);
    assert.deepEqual(playback.getChatHistory("park_chat"), state.messages);
    playback.reset();
  });
}
