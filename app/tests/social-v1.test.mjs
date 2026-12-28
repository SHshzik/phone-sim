import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage, GamePackageValidationError } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createCurrentSave, parseSave } from "../src/save-data.ts";
import { createInitialStoryState, isValidStoryState, stepStory } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1-social/", import.meta.url);
const assets = new URL("./fixtures/game-v1-media/", import.meta.url);

async function load(edit = () => {}) {
  const files = Object.fromEntries(await Promise.all(
    ["game", "characters", "chats", "media", "social", "episode"].map(async (key) => [
      key, JSON.parse(await readFile(new URL(key + ".json", fixture), "utf8")),
    ]),
  ));
  edit(files);
  return loadValidatedGamePackage({
    async readText(path) {
      if (!Object.hasOwn(files, path.replace(/\.json$/, ""))) throw new Error("Missing file");
      return JSON.stringify(files[path.replace(/\.json$/, "")]);
    },
  });
}

const mediaSource = {
  find(path) {
    return { url: "/" + path, readBytes: () => readFile(new URL(path, assets)) };
  },
};

test("social v1 accepts zero, one and two networks and preserves author order and metadata", async () => {
  for (const count of [0, 1, 2]) {
    const game = await load(({ social, episode }) => {
      if (count === 2) return;
      social.apps.length = count;
      social.profiles.length = count;
      social.posts = social.posts.filter(({ profile_id }) => count && profile_id === "mira_courtyard");
      episode.commands = episode.commands.slice(2);
    });
    assert.equal(game.social.apps.length, count);
    assert.equal(game.social.profiles.length, count);
    if (count === 2) {
      assert.deepEqual(game.social.apps.map(({ id }) => id), ["courtyard", "lantern"]);
      assert.deepEqual(game.social.profiles.map(({ character_id }) => character_id), ["mira", "mira"]);
      assert.deepEqual(game.social.profiles.map(({ initially_available }) => initially_available), [true, false]);
      assert.deepEqual(game.social.posts.map(({ initially_published }) => initially_published), [true, false, true, false]);
      assert.deepEqual(game.social.posts.map(({ media_ids }) => media_ids), [[], [], ["park"], ["fountain", "park"]]);
      const media = await prepareGameMedia(game, mediaSource);
      assert.equal(media.resolveSocialAvatar("mira_courtyard").mimeType, "image/jpeg");
      assert.equal(media.resolveSocialAvatar("night_lantern"), undefined);
      assert.throws(() => media.resolve("clouds"), { code: "UNKNOWN_MEDIA" });
      assert.equal(media.resolve("fountain").nsfw, true);
      assert.equal(media.resolve("park").gallery_group, "Прогулка");
    }
  }
  const old = await load(({ game, episode }) => {
    delete game.files.social;
    episode.commands = episode.commands.slice(2);
  });
  assert.equal(old.social, undefined);
});

const structuralCases = [
  ["missing registry", ({ game }) => { game.files.social = "missing.json"; }, "FILE_UNREADABLE", "missing.json"],
  ["unsafe registry", ({ game }) => { game.files.social = "../social.json"; }, "INVALID_PATH", "game.json", "/files/social"],
  ["three apps", ({ social }) => social.apps.push({ id: "third", display_name: "Третья" }), "INVALID_STRUCTURE", "social.json", "/apps"],
  ["invalid app ID", ({ social }) => { social.apps[0].id = "A B"; }, "INVALID_STRUCTURE", "social.json", "/apps/0/id"],
  ["missing availability", ({ social }) => { delete social.profiles[0].initially_available; }, "INVALID_STRUCTURE", "social.json", "/profiles/0/initially_available"],
  ["publication flag type", ({ social }) => { social.posts[0].initially_published = "true"; }, "INVALID_STRUCTURE", "social.json", "/posts/0/initially_published"],
  ["unknown field", ({ social }) => { social.posts[0].collectible = true; }, "INVALID_STRUCTURE", "social.json", "/posts/0/collectible"],
  ["empty post", ({ social }) => { delete social.posts[0].text; }, "INVALID_STRUCTURE", "social.json", "/posts/0/text"],
  ["blank text", ({ social }) => { social.posts[0].text = "  "; }, "INVALID_STRUCTURE", "social.json", "/posts/0/text"],
  ["avatar URL", ({ social }) => { social.profiles[0].avatar_path = "https://example.org/a.png"; }, "INVALID_PATH", "social.json", "/profiles/0/avatar_path"],
  ["avatar traversal", ({ social }) => { social.profiles[0].avatar_path = "media/../a.png"; }, "INVALID_PATH", "social.json", "/profiles/0/avatar_path"],
  ["unknown command", ({ episode }) => { episode.commands[0].type = "subscribe"; }, "INVALID_STRUCTURE", "episode.json", "/commands/0/type"],
  ["command payload", ({ episode }) => { episode.commands[1].text = "Произвольный пост"; }, "INVALID_STRUCTURE", "episode.json", "/commands/1/text"],
];
for (const [label, edit, code, file, fieldPath] of structuralCases) {
  test(`social v1 rejects ${label}`, async () => {
    await assert.rejects(load(edit), { code, file, ...(fieldPath === undefined ? {} : { fieldPath }) });
  });
}

const semanticCases = [
  ["duplicate app", ({ social }) => { social.apps[1].id = social.apps[0].id; }, "DUPLICATE_ID", "/apps/1/id"],
  ["duplicate profile across apps", ({ social }) => { social.profiles[1].id = social.profiles[0].id; }, "DUPLICATE_ID", "/profiles/1/id"],
  ["duplicate post", ({ social }) => { social.posts[1].id = social.posts[0].id; }, "DUPLICATE_ID", "/posts/1/id"],
  ["unknown app", ({ social }) => { social.profiles[0].app_id = "unknown"; }, "UNKNOWN_SOCIAL_APP", "/profiles/0/app_id"],
  ["unknown character", ({ social }) => { social.profiles[0].character_id = "unknown"; }, "UNKNOWN_CHARACTER", "/profiles/0/character_id"],
  ["unknown author", ({ social }) => { social.posts[0].profile_id = "unknown"; }, "UNKNOWN_SOCIAL_PROFILE", "/posts/0/profile_id"],
  ["technical media ID", ({ social }) => { social.posts[0].media_ids = ["clouds"]; }, "UNKNOWN_MEDIA", "/posts/0/media_ids/0"],
  ["duplicate attachment", ({ social }) => social.posts[3].media_ids.push("park"), "DUPLICATE_ID", "/posts/3/media_ids/2"],
  ["avatar alias", ({ social }) => { social.profiles[0].avatar_path = "media/park.png"; }, "SOCIAL_AVATAR_IS_STORY_MEDIA", "/profiles/0/avatar_path"],
  ["video avatar", ({ social }) => { social.profiles[0].avatar_path = "media/movie.mp4"; }, "INVALID_MEDIA_EXTENSION", "/profiles/0/avatar_path"],
  ["video attachment", ({ media }) => { media[0].path = "media/movie.mp4"; }, "INVALID_MEDIA_EXTENSION", "/0/path", "media.json"],
  ["unlock across apps", ({ episode }) => { episode.commands[0].app_id = "courtyard"; }, "SOCIAL_APP_MISMATCH", "/commands/0/profile_id", "episode.json"],
  ["publish across apps", ({ episode }) => { episode.commands[1].app_id = "courtyard"; }, "SOCIAL_APP_MISMATCH", "/commands/1/post_id", "episode.json"],
  ["unknown command app", ({ episode }) => { episode.commands[0].app_id = "unknown"; }, "UNKNOWN_SOCIAL_APP", "/commands/0/app_id", "episode.json"],
  ["unknown command profile", ({ episode }) => { episode.commands[0].profile_id = "unknown"; }, "UNKNOWN_SOCIAL_PROFILE", "/commands/0/profile_id", "episode.json"],
  ["unknown command post", ({ episode }) => { episode.commands[1].post_id = "unknown"; }, "UNKNOWN_SOCIAL_POST", "/commands/1/post_id", "episode.json"],
];
for (const [label, edit, code, fieldPath, file = "social.json"] of semanticCases) {
  test(`social v1 rejects ${label}`, async () => {
    await assert.rejects(load(edit), (error) => {
      assert.ok(error instanceof GamePackageValidationError);
      assert.ok(error.errors.some((entry) => entry.code === code && entry.file === file && entry.fieldPath === fieldPath), error.errors.join("\n"));
      return true;
    });
  });
}

test("avatar bytes must be present and match the static image format", async () => {
  for (const [asset, code] of [
    [undefined, "MEDIA_UNREADABLE"],
    [{ url: "/avatar.jpeg", readBytes: () => readFile(new URL("media/fountain.gif", assets)) }, "INVALID_MEDIA_CONTENT"],
  ]) {
    await assert.rejects(prepareGameMedia(await load(), {
      find: (path) => path === "media/clouds.jpeg" ? asset : mediaSource.find(path),
    }), { code, file: "social.json", fieldPath: "/profiles/0/avatar_path" });
  }
});

for (const commandIndex of [0, 1]) {
  test(`social command ${commandIndex} blocks execution, playback, acceleration and a forged saved cursor`, async () => {
    const game = await load(({ episode }) => { episode.commands = episode.commands.slice(commandIndex); });
    const state = createInitialStoryState(game);
    const blocked = "SOCIAL_COMMAND_UNSUPPORTED";
    assert.deepEqual(stepStory(game, state, state.cursor), { status: "rejected", reason: blocked, state });
    assert.equal(isValidStoryState(game, { ...state, cursor: { ...state.cursor, commandId: "finish" } }), false);
    assert.deepEqual(parseSave(game, "current", JSON.stringify(createCurrentSave(game, state, "2026-12-28T10:00:00Z"))).story, state);

    const reasons = [];
    const playback = createPhonePlayback(game, {
      media: await prepareGameMedia(game, mediaSource),
      now: () => 0,
      schedule: () => assert.fail("Blocked cursor scheduled a timer"),
      readStory: () => state,
      commitStory: () => assert.fail("Blocked cursor committed"),
      reportRejection: (reason) => reasons.push(reason),
    });
    for (const context of [{ screen: "messenger" }, { screen: "chat", chatId: "park_chat" }]) {
      playback.update(context, 2, true);
      assert.deepEqual(playback.getView().route, { status: "blocked", reason: blocked });
      assert.equal(playback.accelerate(state.cursor), false);
    }
    assert.deepEqual(reasons, [blocked, blocked]);
    assert.deepEqual(playback.getCollection().openedMediaIds, []);
    assert.deepEqual(playback.getGallery().map(({ key, status }) => [key, status]), [["park", "locked"], ["fountain", "locked"]]);
  });
}
