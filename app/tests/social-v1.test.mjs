import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage, GamePackageValidationError } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { openSocialTarget } from "../src/social-navigation.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
import { getAccessibleSocialPost, getSocialApps, getAvailableSocialProfiles, getPublishedSocialPosts, getSocialPublicationTime } from "../src/story-social.ts";
import { createCurrentSave, createProfileSave, createSlotSave, parseSave } from "../src/save-data.ts";
import { storyBoundary } from "../src/local-impact.ts";
import { advanceEpisode, continueSocialCommentStory, hasLocalFactAt, submitSocialComment, createInitialStoryState, isValidStoryState, selectChoice, stepStory, subscribeToSocialProfile } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1-social/", import.meta.url);
const assets = new URL("./fixtures/game-v1-media/", import.meta.url);

async function load(edit = () => {}) {
  const files = Object.fromEntries(await Promise.all(
    ["game", "characters", "chats", "media", "social", "variables", "episode", "with-publication",
      "with-notifications", "with-action-waits", "impact", "quiet"].map(async (key) => [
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
    const game = await load(({ game, social, episode }) => {
      if (count === 2) return;
      social.apps.length = count;
      social.profiles.length = count;
      social.posts = social.posts.filter(({ profile_id }) => count && profile_id === "mira_courtyard");
      episode.commands = [];
      game.chapters[0].episodes.length = 1;
    });
    assert.equal(game.social.apps.length, count);
    assert.equal(game.social.profiles.length, count === 2 ? 3 : count);
    if (count === 2) {
      assert.deepEqual(game.social.apps.map(({ id }) => id), ["courtyard", "lantern"]);
      assert.deepEqual(game.social.profiles.map(({ character_id }) => character_id), ["mira", "mira", undefined]);
      assert.deepEqual(game.social.profiles.map(({ initially_available }) => initially_available), [true, false, true]);
      assert.deepEqual(game.social.posts.map(({ initially_published }) => initially_published), [true, true, false, true, false, false]);
      assert.deepEqual(game.social.posts.map(({ media_ids }) => media_ids), [[], [], [], ["park", "bridge"], ["fountain", "park", "bench"], ["fountain", "park"]]);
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
    episode.commands = [];
    game.chapters[0].episodes.length = 1;
  });
  assert.equal(old.social, undefined);
  const oldStart = createInitialStoryState(old);
  assert.deepEqual(oldStart.social, { availableProfileIds: [], publications: [], subscribedProfileIds: [], viewedPostIds: [], likedPostIds: [], submittedComments: [], commentStories: [] });
  const oldSnapshot = createCurrentSave(old, oldStart, savedAt);
  const legacyStory = { ...oldSnapshot.story };
  delete legacyStory.social;
  delete legacyStory.visitedEpisodeIds;
  delete legacyStory.variables;
  assert.deepEqual(parseSave(old, "current", JSON.stringify({ ...oldSnapshot, story: legacyStory })).story, oldStart);
});

const structuralCases = [
  ["invalid comment ID", ({ social }) => { social.posts[1].comments[0].id = "A B"; }, "INVALID_STRUCTURE", "social.json", "/posts/1/comments/0/id"],
  ["missing comment author", ({ social }) => { delete social.posts[1].comments[0].profile_id; }, "INVALID_STRUCTURE", "social.json", "/posts/1/comments/0/profile_id"],
  ["blank comment", ({ social }) => { social.posts[1].comments[0].text = " \n\t"; }, "INVALID_STRUCTURE", "social.json", "/posts/1/comments/0/text"],
  ["extra comment field", ({ social }) => { social.posts[1].comments[0].media_ids = []; }, "INVALID_STRUCTURE", "social.json", "/posts/1/comments/0/media_ids"],
  ["wrong comments type", ({ social }) => { social.posts[1].comments = {}; }, "INVALID_STRUCTURE", "social.json", "/posts/1/comments"],
  ["invalid comment option ID", ({ social }) => { social.posts[1].comment_options[0].id = ""; }, "INVALID_STRUCTURE", "social.json", "/posts/1/comment_options/0/id"],
  ["empty comment option text", ({ social }) => { social.posts[1].comment_options[0].text = ""; }, "INVALID_STRUCTURE", "social.json", "/posts/1/comment_options/0/text"],
  ["extra comment option field", ({ social }) => { social.posts[1].comment_options[0].profile_id = "night_lantern"; }, "INVALID_STRUCTURE", "social.json", "/posts/1/comment_options/0/profile_id"],
  ["wrong comment options type", ({ social }) => { social.posts[1].comment_options = null; }, "INVALID_STRUCTURE", "social.json", "/posts/1/comment_options"],
  ["wrong comment option item type", ({ social }) => { social.posts[1].comment_options[0] = "Привет!"; }, "INVALID_STRUCTURE", "social.json", "/posts/1/comment_options/0"],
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
  ["command payload", ({ episode }) => { episode.commands[0].text = "Произвольный пост"; }, "INVALID_STRUCTURE", "episode.json", "/commands/0/text"],
];
for (const [label, edit, code, file, fieldPath] of structuralCases) {
  test(`social v1 rejects ${label}`, async () => {
    await assert.rejects(load(edit), { code, file, ...(fieldPath === undefined ? {} : { fieldPath }) });
  });
}

const semanticCases = [
  ["unknown comment author", ({ social }) => { social.posts[1].comments[0].profile_id = "unknown"; }, "UNKNOWN_SOCIAL_PROFILE", "/posts/1/comments/0/profile_id"],
  ["unknown network of comment author", ({ social }) => { social.profiles[1].app_id = "unknown"; }, "UNKNOWN_SOCIAL_APP", "/profiles/1/app_id"],
  ["comment author from another network", ({ social }) => { social.posts[1].comments[0].profile_id = "mira_courtyard"; }, "SOCIAL_APP_MISMATCH", "/posts/1/comments/0/profile_id"],
  ["duplicate comment ID with different text", ({ social }) => { social.posts[1].comments[1].id = "greeting"; }, "DUPLICATE_ID", "/posts/1/comments/1/id"],
  ["duplicate comment option ID with different text", ({ social }) => { social.posts[1].comment_options[1].id = "greeting"; }, "DUPLICATE_ID", "/posts/1/comment_options/1/id"],
  ["duplicate app", ({ social }) => { social.apps[1].id = social.apps[0].id; }, "DUPLICATE_ID", "/apps/1/id"],
  ["duplicate profile across apps", ({ social }) => { social.profiles[1].id = social.profiles[0].id; }, "DUPLICATE_ID", "/profiles/1/id"],
  ["duplicate post", ({ social }) => { social.posts[1].id = social.posts[0].id; }, "DUPLICATE_ID", "/posts/1/id"],
  ["unknown app", ({ social }) => { social.profiles[0].app_id = "unknown"; }, "UNKNOWN_SOCIAL_APP", "/profiles/0/app_id"],
  ["unknown character", ({ social }) => { social.profiles[0].character_id = "unknown"; }, "UNKNOWN_CHARACTER", "/profiles/0/character_id"],
  ["unknown author", ({ social }) => { social.posts[0].profile_id = "unknown"; }, "UNKNOWN_SOCIAL_PROFILE", "/posts/0/profile_id"],
  ["technical media ID", ({ social }) => { social.posts[0].media_ids = ["clouds"]; }, "UNKNOWN_MEDIA", "/posts/0/media_ids/0"],
  ["duplicate attachment", ({ social }) => social.posts[5].media_ids.push("park"), "DUPLICATE_ID", "/posts/5/media_ids/2"],
  ["avatar alias", ({ social }) => { social.profiles[0].avatar_path = "media/park.png"; }, "SOCIAL_AVATAR_IS_STORY_MEDIA", "/profiles/0/avatar_path"],
  ["video avatar", ({ social }) => { social.profiles[0].avatar_path = "media/movie.mp4"; }, "INVALID_MEDIA_EXTENSION", "/profiles/0/avatar_path"],
  ["video attachment", ({ media }) => { media[0].path = "media/movie.mp4"; }, "INVALID_MEDIA_EXTENSION", "/0/path", "media.json"],
  ["unlock across apps", ({ episode }) => { episode.commands[3].app_id = "courtyard"; }, "SOCIAL_APP_MISMATCH", "/commands/3/profile_id", "episode.json"],
  ["publish across apps", ({ episode }) => { episode.commands[0].app_id = "courtyard"; }, "SOCIAL_APP_MISMATCH", "/commands/0/post_id", "episode.json"],
  ["unknown command app", ({ episode }) => { episode.commands[0].app_id = "unknown"; }, "UNKNOWN_SOCIAL_APP", "/commands/0/app_id", "episode.json"],
  ["unknown command profile", ({ episode }) => { episode.commands[3].profile_id = "unknown"; }, "UNKNOWN_SOCIAL_PROFILE", "/commands/3/profile_id", "episode.json"],
  ["unknown command post", ({ episode }) => { episode.commands[0].post_id = "unknown"; }, "UNKNOWN_SOCIAL_POST", "/commands/0/post_id", "episode.json"],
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

test("comment stories allow several entry points and empty terminal options", async () => {
  const game = await load(({ social }) => {
    const notice = social.posts[1];
    notice.comment_options[0].next_node_id = "bridge_route";
    notice.comment_story.nodes[0].options.splice(1, 1);
    notice.comment_story.nodes[3].options = [];
  });
  const notice = game.social.posts[1];
  assert.deepEqual(notice.comment_options.map(({ next_node_id }) => next_node_id), ["bridge_route", "meeting"]);
  assert.deepEqual(notice.comment_story.nodes[3].options, []);
});

const storyPath = "/posts/1/comment_story";
const firstNodePath = `${storyPath}/nodes/0`;
const initialLinkPath = "/posts/1/comment_options/1/next_node_id";
const invalidCommentStories = [
  ["wrong graph type", (post) => { post.comment_story = []; }, "INVALID_STRUCTURE", storyPath],
  ["missing nodes", (post) => { delete post.comment_story.nodes; }, "INVALID_STRUCTURE", `${storyPath}/nodes`],
  ["empty nodes", (_, nodes) => { nodes.length = 0; }, "INVALID_STRUCTURE", `${storyPath}/nodes`],
  ["empty replies", (_, [node]) => { node.replies = []; }, "INVALID_STRUCTURE", `${firstNodePath}/replies`],
  ["blank reply", (_, [node]) => { node.replies[0].text = " \t"; }, "INVALID_STRUCTURE", `${firstNodePath}/replies/0/text`],
  ["invalid node ID", (_, [node]) => { node.id = "A B"; }, "INVALID_STRUCTURE", `${firstNodePath}/id`],
  ["invalid link ID", (_, [node]) => { node.options[0].next_node_id = "-"; }, "INVALID_STRUCTURE", `${firstNodePath}/options/0/next_node_id`],
  ["wrong local options type", (_, [node]) => { node.options = {}; }, "INVALID_STRUCTURE", `${firstNodePath}/options`],
  ["unexpected effect", (_, [node]) => { node.options[0].effects = []; }, "INVALID_STRUCTURE", `${firstNodePath}/options/0/effects`],
  ["unexpected reply field", (_, [node]) => { node.replies[0].next_node_id = "finish"; }, "INVALID_STRUCTURE", `${firstNodePath}/replies/0/next_node_id`],
  ["duplicate node ID", (_, nodes) => { nodes[1].id = nodes[0].id; }, "DUPLICATE_ID", `${storyPath}/nodes/1/id`],
  ["duplicate reply ID", (_, [node]) => { node.replies[1].id = node.replies[0].id; }, "DUPLICATE_ID", `${firstNodePath}/replies/1/id`],
  ["duplicate option ID", (_, [node]) => { node.options[1].id = node.options[0].id; }, "DUPLICATE_ID", `${firstNodePath}/options/1/id`],
  ["unknown reply profile", (_, [node]) => { node.replies[0].profile_id = "unknown"; }, "UNKNOWN_SOCIAL_PROFILE", `${firstNodePath}/replies/0/profile_id`],
  ["reply profile from another network", (_, [node]) => { node.replies[0].profile_id = "mira_courtyard"; }, "SOCIAL_APP_MISMATCH", `${firstNodePath}/replies/0/profile_id`],
  ["entry link without graph", (post) => { delete post.comment_story; }, "COMMENT_STORY_REQUIRED", initialLinkPath],
  ["graph without entry link", (post) => { delete post.comment_options[1].next_node_id; }, "COMMENT_STORY_NO_ENTRY", "/posts/1/comment_options"],
  ["unknown entry", (post) => { post.comment_options[1].next_node_id = "unknown"; }, "UNKNOWN_COMMENT_STORY_NODE", initialLinkPath],
  ["unknown local target", (_, [node]) => { node.options[0].next_node_id = "unknown"; }, "UNKNOWN_COMMENT_STORY_NODE", `${firstNodePath}/options/0/next_node_id`],
  ["self loop", (_, [node]) => { node.options[0].next_node_id = node.id; }, "INVALID_COMMENT_STORY_TARGET", `${firstNodePath}/options/0/next_node_id`],
  ["back edge closing a cycle", (_, nodes) => { nodes[1].options[0].next_node_id = nodes[0].id; }, "INVALID_COMMENT_STORY_TARGET", `${storyPath}/nodes/1/options/0/next_node_id`],
  ["unreachable node", (_, [node]) => { node.options.splice(1, 1); }, "UNREACHABLE_COMMENT_STORY_NODE", `${storyPath}/nodes/2/id`],
];
for (const [label, edit, code, fieldPath] of invalidCommentStories) {
  test(`comment story rejects ${label}`, async () => {
    const loading = load(({ social }) => edit(social.posts[1], social.posts[1].comment_story.nodes));
    const expected = { code, file: "social.json", fieldPath };
    if (code === "INVALID_STRUCTURE") {
      await assert.rejects(loading, expected);
    } else {
      await assert.rejects(loading, (error) => {
        assert.ok(error instanceof GamePackageValidationError);
        assert.ok(error.errors.some((entry) => entry.code === code && entry.file === expected.file && entry.fieldPath === fieldPath),
          error.errors.join("\n"));
        return true;
      });
    }
  });
}

test("comment story transitions cannot resolve nodes from another post in the same network", async () => {
  await assert.rejects(load(({ social }) => {
    const [notice, plans] = social.posts.slice(1, 3);
    const foreign = {
      id: "foreign",
      replies: [{ id: "reply", profile_id: "night_lantern", text: "До завтра." }],
    };
    plans.comment_options = [{ id: "start", text: "До связи!", next_node_id: foreign.id }];
    plans.comment_story = { nodes: [foreign] };
    notice.comment_story.nodes[0].options[2].next_node_id = foreign.id;
  }), (error) => {
    assert.ok(error instanceof GamePackageValidationError);
    assert.deepEqual(error.errors.map(({ code, fieldPath }) => [code, fieldPath]),
      [["UNKNOWN_COMMENT_STORY_NODE", `${firstNodePath}/options/2/next_node_id`]]);
    return true;
  });
});

test("social v1 accepts empty comment arrays", async () => {
  const game = await load(({ social }) => {
    social.posts[0].comments = [];
    social.posts[0].comment_options = [];
  });
  assert.deepEqual(game.social.posts[0].comments, []);
  assert.deepEqual(game.social.posts[0].comment_options, []);
});

test("only opened comment authors are projected and definitions stay out of saves", async () => {
  const game = await load();
  const withoutComments = await load(({ social }) => {
    for (const post of social.posts) {
      delete post.comments;
      delete post.comment_options;
      delete post.comment_story;
    }
  });
  const initial = createInitialStoryState(game);
  const subscription = subscribeToSocialProfile(game, initial, "lantern", "lantern_editor");
  assert.equal(subscription.status, "applied");
  assert.deepEqual(getAccessibleSocialPost(game.social, subscription.state.social, "lantern", "notice"), {
    postId: "notice", profileId: "lantern_editor", publishedAtMinutes: startMinutes,
    mediaIds: [], text: "Добро пожаловать!", liked: false,
    comments: [{
      kind: "author", key: "notice/static/greeting", id: "greeting", text: "Заходите почаще.",
      author: { id: "lantern_editor", display_name: "Редакция", handle: "editor" },
    }],
    commentOptions: [
      { id: "greeting", text: "Спасибо за приглашение!" },
      { id: "see_you", text: "До встречи!" },
    ],
  });
  const baseline = subscribeToSocialProfile(withoutComments, createInitialStoryState(withoutComments),
    "lantern", "lantern_editor");
  assert.equal(baseline.status, "applied");
  assert.deepEqual(createCurrentSave(game, subscription.state, savedAt),
    createCurrentSave(withoutComments, baseline.state, savedAt));
});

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

const savedAt = "2026-12-28T10:00:00Z";
const startMinutes = 8 * 60 + 40;
const chat = (chatId) => ({ screen: "chat", chatId });
const messenger = { screen: "messenger" };

function step(game, state, id) {
  assert.equal(state.cursor.commandId, id);
  const result = stepStory(game, state, state.cursor);
  assert.equal(result.status, "applied");
  return result.state;
}

function posts(game, state, appId, profileId) {
  return getPublishedSocialPosts(game.social, state.social, appId, profileId).map(({ postId }) => postId);
}

test("initial state and selectors isolate both networks and keep publication facts private until unlock", async () => {
  const game = await load();
  const initial = createInitialStoryState(game);
  assert.deepEqual(getSocialApps(game.social).map(({ id }) => id), ["courtyard", "lantern"]);
  assert.deepEqual(initial.social, {
    subscribedProfileIds: [],
    viewedPostIds: [],
    likedPostIds: [],
    submittedComments: [],
    commentStories: [],
    availableProfileIds: ["mira_courtyard", "lantern_editor"],
    publications: ["hello", "notice", "park_view"].map((postId) => ({ postId, publishedAtMinutes: startMinutes })),
  });
  assert.deepEqual(getAvailableSocialProfiles(game.social, initial.social, "lantern").map(({ id }) => id), ["lantern_editor"]);
  assert.deepEqual(getAvailableSocialProfiles(game.social, initial.social, "courtyard"), [
    { id: "mira_courtyard", app_id: "courtyard", handle: "mira_walks", display_name: "Мира", description: "Заметки о прогулках" },
  ]);
  assert.deepEqual(posts(game, initial, "courtyard", "mira_courtyard"), ["hello", "park_view"]);
  assert.deepEqual(posts(game, initial, "lantern", "lantern_editor"), ["notice"]);

  const published = step(game, initial, "publish");
  assert.deepEqual(published.social.publications.at(-1), { postId: "plans", publishedAtMinutes: startMinutes });
  assert.strictEqual(published.messages, initial.messages);
  assert.strictEqual(published.variables, initial.variables);
  assert.strictEqual(published.availableChatIds, initial.availableChatIds);
  assert.equal(published.storyMinutes, initial.storyMinutes);
  assert.deepEqual(posts(game, published, "lantern", "night_lantern"), []);
  assert.equal(getSocialPublicationTime(game.social, published.social, "lantern", "plans"), undefined);
  assert.deepEqual(stepStory(game, published, initial.cursor), { status: "rejected", reason: "STALE_CURSOR", state: published });

  let state = step(game, step(game, published, "greeting"), "advance");
  const socialBeforeUnlock = state.social;
  state = step(game, state, "unlock");
  assert.deepEqual(state.social.availableProfileIds, ["mira_courtyard", "lantern_editor", "night_lantern"]);
  assert.deepEqual(state.social.publications, socialBeforeUnlock.publications);
  assert.deepEqual(getAvailableSocialProfiles(game.social, state.social, "lantern").map(({ id }) => id),
    ["night_lantern", "lantern_editor"]);
  assert.deepEqual(posts(game, state, "lantern", "night_lantern"), ["plans"]);
  assert.deepEqual(posts(game, state, "courtyard", "night_lantern"), []);
  assert.equal(getSocialPublicationTime(game.social, state.social, "courtyard", "plans"), undefined);
  assert.equal(getSocialPublicationTime(game.social, state.social, "lantern", "plans"), startMinutes);
  assert.equal(getSocialPublicationTime(game.social, state.social, "lantern", "walk"), undefined);

  const socialAfterUnlock = state.social;
  state = step(game, step(game, state, "publish_again"), "unlock_again");
  assert.strictEqual(state.social, socialAfterUnlock);
  assert.equal(state.storyMinutes, startMinutes + 7);
  const choice = selectChoice(game, state, state.cursor, "share");
  assert.equal(choice.status, "applied");
  state = step(game, step(game, choice.state, "route"), "publish_walk");
  assert.deepEqual(posts(game, state, "lantern", "night_lantern"), ["walk", "plans"]);
  assert.equal(getSocialPublicationTime(game.social, state.social, "lantern", "walk"), startMinutes + 7);
});

test("current and slot verify publication times, availability and the executed route", async () => {
  const game = await load();
  const initial = createInitialStoryState(game);
  const old = createCurrentSave(game, initial, savedAt);
  const oldJson = JSON.stringify({ ...old, story: { ...old.story, social: undefined } });
  assert.deepEqual(parseSave(game, "current", oldJson).story, initial);

  let early = initial;
  for (const id of ["publish", "greeting", "advance", "unlock", "publish_again", "unlock_again"]) early = step(game, early, id);
  const earlySlot = createSlotSave(game, "early", early, savedAt);
  assert.deepEqual(parseSave(game, "slot", JSON.stringify(earlySlot)).story, early);
  const choice = selectChoice(game, early, early.cursor, "keep");
  assert.equal(choice.status, "applied");
  const quiet = step(game, step(game, choice.state, "route"), "finish_quiet");
  assert.deepEqual(quiet.visitedEpisodeIds, ["social", "quiet"]);
  const quietCurrent = createCurrentSave(game, quiet, savedAt);
  assert.deepEqual(parseSave(game, "current", JSON.stringify(quietCurrent)).story, quiet);

  for (const edit of [
    (s) => { delete s.social; },
    (s) => { s.social = null; },
    (s) => { s.social.availableProfileIds.push("unknown"); },
    (s) => { s.social.availableProfileIds.push("night_lantern"); },
    (s) => { s.social.availableProfileIds.pop(); },
    (s) => { s.social.publications.push(s.social.publications[0]); },
    (s) => { s.social.publications.pop(); },
    (s) => { s.social.publications[0].postId = "unknown"; },
    (s) => { s.social.publications.at(-1).publishedAtMinutes += 7; },
    (s) => { s.social.publications.push({ postId: "walk", publishedAtMinutes: s.storyMinutes }); },
  ]) {
    for (const record of [quietCurrent, earlySlot]) {
      const bad = structuredClone(record);
      edit(bad.story);
      assert.equal(isValidStoryState(game, bad.story), false);
      assert.throws(() => parseSave(game, record.kind, JSON.stringify(bad)), { code: "INCOMPATIBLE_STORY" });
      assert.deepEqual(stepStory(game, bad.story, bad.story.cursor),
        { status: "rejected", reason: "INVALID_SOCIAL_STATE", state: bad.story });
    }
  }
});

test("invalid live references reject without committing or retrying", async () => {
  for (const invalid of [{ app_id: "courtyard" }, { post_id: "unknown" }, { app_id: "unknown" }]) {
    const game = await load();
    const state = createInitialStoryState(game);
    Object.assign(game.chapters[0].episodes[0].commands[0], invalid);
    assert.deepEqual(stepStory(game, state, state.cursor), { status: "rejected", reason: "INVALID_SOCIAL_COMMAND", state });
    const callbacks = new Set();
    const rejections = [];
    const playback = createPhonePlayback(game, {
      media: await prepareGameMedia(game, mediaSource),
      now: () => 0,
      schedule(delay, callback) {
        assert.equal(delay, 0);
        callbacks.add(callback);
        return () => callbacks.delete(callback);
      },
      readStory: () => state,
      commitStory: () => assert.fail("Invalid command committed"),
      reportRejection: (reason) => rejections.push(reason),
    });
    playback.update(messenger, 1, false);
    const [callback] = callbacks;
    assert.ok(callbacks.delete(callback));
    callback();
    callback();
    assert.equal(callbacks.size, 0);
    assert.deepEqual(rejections, ["INVALID_SOCIAL_COMMAND"]);
    assert.equal(playback.getView().socialNotification, undefined);
  }
});

test("persistent playback saves social control steps, restores slots and pauses stale callbacks", async () => {
  const game = await load();
  const initial = createInitialStoryState(game);
  const oldCurrent = JSON.stringify({
    ...createCurrentSave(game, initial, savedAt),
    story: { ...initial, social: undefined },
  });
  const global = createProfileSave(game, { gameId: game.manifest.id, openedMediaIds: ["park"] },
    { speed: 2, blur: false, autoReplies: true, showChoiceConsequences: true });
  const profileJson = JSON.stringify(global);
  const files = new Map([["current", oldCurrent], ["profile", profileJson]]);
  const writes = [];
  const key = ({ kind, slotId }) => kind === "slot" ? slotId : kind;
  const repository = createSaveRepository({
    async read(address) { return files.get(key(address)) ?? null; },
    async write(address, json) {
      writes.push(key(address));
      files.set(key(address), json);
    },
    async listSlots() { return [...files.keys()].filter((id) => id.startsWith("slot-")); },
  });

  const callbacks = new Map();
  let time = 0;
  let session;
  const media = await prepareGameMedia(game, mediaSource);
  async function reopen() {
    session?.activate({ screen: "blocked" });
    assert.equal(callbacks.size, 0);
    const opened = await openPersistentSession(game, {
      media, repository, savedAt: () => savedAt, now: () => time,
      schedule(delay, callback) {
        callbacks.set(callback, delay);
        return () => callbacks.delete(callback);
      },
    });
    assert.equal(opened.status, "ready");
    session = opened.session;
  }

  function tick(delay = 0) {
    assert.equal(callbacks.size, 1);
    const [[callback, scheduledDelay]] = callbacks;
    assert.equal(scheduledDelay, delay);
    callbacks.delete(callback);
    time += delay;
    callback();
  }

  await reopen();
  assert.deepEqual(session.getStory(), initial);
  await session.flush();
  assert.equal(files.get("current"), oldCurrent);
  assert.deepEqual(writes, []);
  session.activate(messenger);
  const [bootstrapCancelled] = callbacks.keys();
  session.activate({ screen: "home" });
  bootstrapCancelled();
  await session.flush();
  assert.deepEqual(writes, []);
  session.activate(messenger);
  assert.equal(session.accelerate(initial.cursor), false);
  tick();
  await session.flush();
  const firstPublication = session.getStory();
  assert.equal(firstPublication.messages.length, 0);
  assert.deepEqual(JSON.parse(files.get("current")).story, firstPublication);
  assert.deepEqual(writes, ["current"]);
  await reopen();
  assert.deepEqual(session.getStory(), firstPublication);
  assert.deepEqual(writes, ["current"]);

  session.activate(chat("park_chat"));
  tick(500);
  tick();
  const beforeUnlock = session.getStory();
  const [unlockCancelled] = callbacks.keys();
  await session.flush();
  const beforePause = writes.length;
  for (const context of [chat("other_chat"), { screen: "gallery" }, { screen: "blocked" }]) {
    session.activate(context);
    unlockCancelled();
    assert.equal(session.accelerate(beforeUnlock.cursor), false);
    assert.equal(callbacks.size, 0);
    assert.strictEqual(session.getStory(), beforeUnlock);
  }
  await session.flush();
  assert.equal(writes.length, beforePause);
  session.activate(chat("park_chat"));
  unlockCancelled();
  assert.strictEqual(session.getStory(), beforeUnlock);
  tick();
  tick();
  tick();
  const early = session.getStory();
  await session.saveSlot("slot-early");
  const earlyJson = files.get("slot-early");
  assert.deepEqual(posts(game, early, "lantern", "night_lantern"), ["plans"]);

  assert.equal(session.selectChoice(early.cursor, "share"), true);
  tick();
  assert.equal(session.getStory().cursor.episodeId, "with_publication");
  tick();
  await session.flush();
  const shared = session.getStory();
  const [finishCancelled] = callbacks.keys();
  assert.deepEqual(JSON.parse(files.get("current")).story, shared);
  assert.deepEqual(posts(game, shared, "lantern", "night_lantern"), ["walk", "plans"]);
  assert.equal(session.getView().context.chatId, "park_chat");
  await reopen();
  finishCancelled();
  assert.deepEqual(session.getStory(), shared);
  assert.equal(session.getView().context.screen, "home");
  assert.equal(callbacks.size, 0);
  await session.saveSlot("slot-shared");
  const sharedJson = files.get("slot-shared");

  await session.loadSlot("slot-early");
  assert.deepEqual(session.getStory(), early);
  session.activate(chat("park_chat"));
  assert.equal(session.selectChoice(early.cursor, "keep"), true);
  tick();
  tick();
  await session.flush();
  const quiet = session.getStory();
  assert.deepEqual(quiet.visitedEpisodeIds, ["social", "quiet"]);
  assert.deepEqual(posts(game, quiet, "lantern", "night_lantern"), ["plans"]);
  await reopen();
  assert.deepEqual(session.getStory(), quiet);

  await session.startNewStory();
  assert.deepEqual(session.getStory(), initial);
  assert.deepEqual(session.getSettings(), global.settings);
  assert.deepEqual(session.getCollection(), global.collection);
  assert.deepEqual(JSON.parse(files.get("profile")), {
    ...JSON.parse(profileJson), readMessageIds: ["hello_mira", "share_walk", "keep_walk"],
  });
  assert.equal(files.get("slot-early"), earlyJson);
  assert.equal(files.get("slot-shared"), sharedJson);

  const corrupt = JSON.stringify({ ...createCurrentSave(game, initial, savedAt), story: { ...initial, social: null } });
  files.set("current", corrupt);
  const beforeCorruption = writes.length;
  const refused = await openPersistentSession(game, {
    media, repository, savedAt: () => savedAt, now: () => time, schedule: () => assert.fail("Invalid save scheduled a step"),
  });
  assert.equal(refused.status, "error");
  assert.equal(refused.error.cause.code, "INCOMPATIBLE_STORY");
  assert.equal(files.get("current"), corrupt);
  assert.equal(writes.length, beforeCorruption);
});

const courtyard = { screen: "social", appId: "courtyard" };
const lantern = { screen: "social", appId: "lantern" };

function subscription(session, appId = "courtyard", profileId = "mira_courtyard") {
  return { appId, profileId, contextToken: session.getView().socialContextToken };
}

async function socialSession(game, source = mediaSource) {
  const files = new Map();
  const writes = [];
  const callbacks = new Map();
  const media = await prepareGameMedia(game, source);
  const addressKey = ({ kind, slotId }) => kind === "slot" ? slotId : kind;
  let time = 0;
  let failProfile = false;
  let failCurrent = false;
  const repository = createSaveRepository({
    async read(address) { return files.get(addressKey(address)) ?? null; },
    async write(address, json) {
      writes.push(addressKey(address));
      if (address.kind === "profile" && failProfile) {
        failProfile = false;
        throw new Error("profile write failed");
      }
      if (address.kind === "current" && failCurrent) {
        failCurrent = false;
        throw new Error("current write failed");
      }
      files.set(addressKey(address), json);
    },
    async listSlots() { return [...files.keys()].filter((id) => id.startsWith("slot-")); },
  });
  const options = {
    media, repository, savedAt: () => savedAt, now: () => time,
    schedule(delay, callback) {
      callbacks.set(callback, delay);
      return () => callbacks.delete(callback);
    },
  };
  return {
    files, writes, callbacks, repository,
    failNextProfile() { failProfile = true; },
    failNextCurrent() { failCurrent = true; },
    async open() {
      const result = await openPersistentSession(game, options);
      assert.equal(result.status, "ready");
      return result.session;
    },
    tick(expectedDelay = 0) {
      assert.equal(callbacks.size, 1);
      const [[callback, delay]] = callbacks;
      assert.equal(delay, expectedDelay);
      callbacks.delete(callback);
      time += delay;
      callback();
    },
  };
}

function reachSocialBranch(session, run, choice = "share") {
  session.activate(messenger);
  run.tick();
  session.activate(chat("park_chat"));
  assert.equal(session.accelerate(session.getStory().cursor), true);
  for (const id of ["advance", "unlock", "publish_again", "unlock_again"]) {
    assert.equal(session.getStory().cursor.commandId, id);
    run.tick();
  }
  assert.equal(session.selectChoice(session.getStory().cursor, choice), true);
  run.tick();
}

test("local comment stories branch, converge and restore without advancing the main story", async () => {
  const game = await load();
  const run = await socialSession(game);
  let session = await run.open();
  const notice = { ...lantern, postId: "notice" };
  const park = { ...courtyard, postId: "park_view" };
  function action(nodeId, optionId, { appId, postId } = notice) {
    return { ...postView(session, postId, appId), nodeId, optionId };
  }
  const view = () => session.getSocialPost("lantern", "notice");
  const applied = { status: "applied" };
  const rejected = (reason) => ({ status: "rejected", reason });

  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  assert.equal(session.activate(park), true);
  assert.deepEqual(session.submitSocialComment(action(undefined, "ask_route", park)), applied);
  assert.deepEqual(session.getSocialPost("courtyard", "park_view").commentStory, { status: "waiting", nodeId: "route" });
  const oldParkAction = action("route", "thanks", park);
  session.activate(lantern);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "lantern", "lantern_editor")), true);
  assert.equal(session.activate(notice), true);
  await session.flush();
  const hidden = session.getStory();
  const before = view();
  assert.deepEqual(before.commentOptions, [
    { id: "greeting", text: "Спасибо за приглашение!" },
    { id: "see_you", text: "До встречи!" },
  ]);
  assert.deepEqual(before.comments.map(({ id }) => id), ["greeting"]);
  const writes = run.writes.length;
  assert.deepEqual(session.submitSocialComment(action(undefined, "see_you")), rejected("COMMENT_STORY_TARGET_UNAVAILABLE"));
  assert.strictEqual(session.getStory(), hidden);
  assert.deepEqual(view(), before);
  await session.flush();
  assert.equal(run.writes.length, writes);
  assert.equal(session.getRejection(), undefined);

  const fakeHidden = structuredClone(createCurrentSave(game, hidden, savedAt));
  fakeHidden.story.social.submittedComments.push({ postId: "notice", commentOptionId: "see_you" });
  fakeHidden.story.social.commentStories.push({ postId: "notice", choices: [] });
  assert.throws(() => parseSave(game, "current", JSON.stringify(fakeHidden)), { code: "INCOMPATIBLE_STORY" });

  reachSocialBranch(session, run);
  await session.saveSlot("slot-before");
  assert.equal(session.activate(notice), true);
  const position = session.getStory();
  const collection = session.getCollection();
  const entryWrites = run.writes.length;
  assert.deepEqual(session.continueSocialCommentStory(action("meeting", "park")), rejected("COMMENT_STORY_NOT_STARTED"));
  assert.deepEqual(session.submitSocialComment(action(undefined, "see_you")), applied);
  assert.deepEqual(session.submitSocialComment(action(undefined, "see_you")), rejected("ALREADY_COMMENTED"));
  assert.deepEqual(view().commentStory, { status: "waiting", nodeId: "meeting" });
  assert.deepEqual(view().comments.map(({ key }) => key), [
    "notice/static/greeting", "notice/static/owl_note", "notice/initial/see_you",
    "notice/node/meeting/reply/reply", "notice/node/meeting/reply/owl_reply",
  ]);
  assert.deepEqual(view().comments.at(-1).author, { id: "night_lantern", display_name: "Сова", handle: "night_owl" });
  assert.deepEqual(view().commentOptions, [
    { id: "park", text: "Заглянем в парк." }, { id: "bridge", text: "Пройдём по мосту." },
    { id: "later", text: "Договоримся в другой день." },
  ]);
  assert.deepEqual(session.getStory(), {
    ...position, social: { ...position.social,
      submittedComments: [...position.social.submittedComments, { postId: "notice", commentOptionId: "see_you" }],
      commentStories: [...position.social.commentStories, { postId: "notice", choices: [] }],
    },
  });
  assert.strictEqual(session.getCollection(), collection);
  assert.equal(session.getView().socialNotification, undefined);
  assert.equal(run.callbacks.size, 0);
  await session.flush();
  assert.deepEqual(run.writes.slice(entryWrites), ["current"]);
  assert.deepEqual(JSON.parse(run.files.get("current")).story.social.commentStories.at(-1), { postId: "notice", choices: [] });
  await session.saveSlot("slot-entry");
  const entryView = view();
  assert.deepEqual(session.continueSocialCommentStory(action("meeting", "agree")), rejected("UNKNOWN_COMMENT_OPTION"));
  assert.deepEqual(session.continueSocialCommentStory({ ...action("meeting", "park"), appId: "courtyard" }),
    rejected("INVALID_SOCIAL_CONTEXT"));

  const choosePark = action("meeting", "park");
  assert.deepEqual(session.continueSocialCommentStory(choosePark), applied);
  assert.deepEqual(session.continueSocialCommentStory(choosePark), rejected("STALE_COMMENT_STORY_NODE"));
  assert.deepEqual(view().commentOptions, [{ id: "park", text: "Подходит." }]);
  assert.deepEqual(view().comments.slice(-2).map(({ text }) => text), ["Заглянем в парк.", "В парке пока тихо."]);
  await session.saveSlot("slot-park");
  const parkView = view();
  const leaveParkBranch = action("park_route", "park");
  session.activate(park);
  assert.deepEqual(session.continueSocialCommentStory(leaveParkBranch), rejected("INVALID_SOCIAL_CONTEXT"));
  assert.deepEqual(session.continueSocialCommentStory(oldParkAction), rejected("INVALID_SOCIAL_CONTEXT"));
  assert.deepEqual(session.continueSocialCommentStory(action("route", "thanks", park)), applied);
  assert.deepEqual(session.getSocialPost("courtyard", "park_view").commentStory, { status: "completed" });
  assert.deepEqual(session.getSocialPost("courtyard", "park_view").comments.at(-1).key, "park_view/node/route/choice/thanks");

  // A local history can wait while the main story resumes and reaches its finale.
  assert.equal(session.activate(chat("park_chat")), true);
  for (const id of ["publish_walk", "publish_update", "repeat_update", "finish_shared"]) {
    assert.equal(session.getStory().cursor.commandId, id);
    run.tick();
  }
  assert.equal(session.getStory().status, "story-completed");
  assert.deepEqual(view(), parkView);
  await session.flush();
  const persisted = run.files.get("current");
  const beforeReopen = run.writes.length;
  session = await run.open();
  assert.deepEqual(view(), parkView);
  assert.equal(run.writes.length, beforeReopen);
  assert.equal(run.files.get("current"), persisted);
  session.activate(notice);
  assert.deepEqual(session.continueSocialCommentStory(leaveParkBranch), rejected("INVALID_SOCIAL_CONTEXT"));
  const ending = action("park_route", "park");
  run.failNextCurrent();
  assert.deepEqual(session.continueSocialCommentStory(ending), applied);
  assert.deepEqual(session.continueSocialCommentStory(ending), rejected("COMMENT_STORY_COMPLETED"));
  assert.deepEqual(view().commentStory, { status: "completed" });
  assert.deepEqual(view().commentOptions, []);
  assert.equal(view().comments.filter(({ key }) => key === "notice/node/finish/reply/reply").length, 1);
  assert.equal(session.getStory().status, "story-completed");
  assert.equal(run.callbacks.size, 0);
  await assert.rejects(session.flush(), /current write failed/);
  assert.equal(run.files.get("current"), persisted);
  await session.retryAutosave();
  await session.saveSlot("slot-finish");
  assert.deepEqual((await run.open()).getSocialPost("lantern", "notice"), view());

  const loading = session.loadSlot("slot-entry");
  assert.deepEqual(session.continueSocialCommentStory(ending), rejected("INVALID_SOCIAL_CONTEXT"));
  await loading;
  assert.deepEqual(view(), entryView);
  session.activate(notice);
  assert.deepEqual(session.continueSocialCommentStory(action("meeting", "bridge")), applied);
  assert.deepEqual(view().comments.slice(-2).map(({ text }) => text), ["Пройдём по мосту.", "С моста видно фонари."]);
  await session.saveSlot("slot-bridge");
  const bridgeView = view();
  await session.loadSlot("slot-park");
  assert.deepEqual(view(), parkView);
  await session.loadSlot("slot-bridge");
  assert.deepEqual(view(), bridgeView);
  session.activate(notice);
  assert.deepEqual(session.continueSocialCommentStory(action("bridge_route", "agree")), applied);
  assert.deepEqual(view().commentStory, { status: "completed" });
  assert.deepEqual(view().comments.at(-1).text, "Тогда встречаемся вечером.");
  assert.equal(view().comments.some(({ text }) => text === "В парке пока тихо."), false);

  await session.loadSlot("slot-before");
  assert.equal(view().commentStory, undefined);
  assert.deepEqual(view().commentOptions, before.commentOptions);
  assert.deepEqual(session.getSocialPost("courtyard", "park_view").commentStory, { status: "waiting", nodeId: "route" });
  session.activate(notice);
  assert.equal(session.submitSocialComment(action(undefined, "greeting")).status, "applied");
  const ordinary = session.getStory();
  const ordinarySlot = structuredClone(createSlotSave(game, "slot-previous", ordinary, savedAt));
  ordinarySlot.story.social.submittedComments = [{ postId: "notice", commentOptionId: "greeting" }];
  delete ordinarySlot.story.social.commentStories;
  assert.deepEqual(parseSave(game, "slot", JSON.stringify(ordinarySlot)).story.social,
    { ...ordinary.social, submittedComments: ordinarySlot.story.social.submittedComments, commentStories: [] });
  const lateSlot = run.files.get("slot-finish");
  const global = session.getCollection();
  await session.startNewStory();
  assert.deepEqual(session.getStory(), createInitialStoryState(game));
  assert.deepEqual(session.getCollection(), global);
  assert.equal(run.files.get("slot-finish"), lateSlot);
});

test("a hidden reply blocks continuation atomically until the main story opens its author", async () => {
  const game = await load(({ social }) => {
    social.posts[1].comment_story.nodes[0].replies.pop();
  });
  const run = await socialSession(game);
  const session = await run.open();
  const context = { ...lantern, postId: "notice" };
  const action = () => ({ ...postView(session, "notice"), nodeId: "meeting", optionId: "bridge" });
  session.activate(lantern);
  session.subscribeToSocialProfile(subscription(session, "lantern", "lantern_editor"));
  session.activate(context);
  assert.equal(session.submitSocialComment({ ...postView(session, "notice"), optionId: "see_you" }).status, "applied");
  await session.flush();
  const state = session.getStory();
  const view = session.getSocialPost("lantern", "notice");
  const writes = run.writes.length;
  assert.deepEqual(session.continueSocialCommentStory(action()), { status: "rejected", reason: "COMMENT_STORY_TARGET_UNAVAILABLE" });
  assert.strictEqual(session.getStory(), state);
  assert.deepEqual(session.getSocialPost("lantern", "notice"), view);
  await session.flush();
  assert.equal(run.writes.length, writes);
  reachSocialBranch(session, run);
  session.activate(context);
  assert.equal(session.continueSocialCommentStory(action()).status, "applied");
  assert.deepEqual(session.getSocialPost("lantern", "notice").commentStory, { status: "waiting", nodeId: "bridge_route" });
  await session.flush();
});

test("v1 checks an exact local path for each submitted entry and preserves previous saves", async () => {
  const game = await load();
  const run = await socialSession(game);
  const session = await run.open();
  session.activate(lantern);
  session.subscribeToSocialProfile(subscription(session, "lantern", "lantern_editor"));
  const legacyState = session.getStory();
  reachSocialBranch(session, run);
  session.activate({ ...lantern, postId: "notice" });
  const action = { ...postView(session, "notice"), optionId: "see_you" };
  assert.equal(session.submitSocialComment(action).status, "applied");
  assert.equal(session.continueSocialCommentStory({ ...action, nodeId: "meeting", optionId: "park" }).status, "applied");
  assert.equal(session.continueSocialCommentStory({ ...action, nodeId: "park_route", optionId: "park" }).status, "applied");
  await session.flush();

  for (const [kind, create] of [
    ["current", (state) => createCurrentSave(game, state, savedAt)],
    ["slot", (state) => createSlotSave(game, "slot-test", state, savedAt)],
  ]) {
    const legacy = structuredClone(create(legacyState));
    delete legacy.story.social.commentStories;
    assert.deepEqual(parseSave(game, kind, JSON.stringify(legacy)).story, legacyState);
    const valid = create(session.getStory());
    assert.deepEqual(parseSave(game, kind, JSON.stringify(valid)), valid);
    for (const edit of [
      (social) => { delete social.commentStories; },
      (social) => { social.commentStories = null; },
      (social) => { social.commentStories = []; },
      (social) => { social.commentStories.push(social.commentStories[0]); },
      (social) => { social.submittedComments = []; },
      (social) => { social.submittedComments[0].commentOptionId = "greeting"; },
      (social) => { social.subscribedProfileIds = []; },
      (social) => { social.commentStories[0].postId = "walk"; },
      (social) => { social.commentStories[0].cursor = "finish"; },
      (social) => { social.commentStories[0].choices[0].nodeId = "park_route"; },
      (social) => { social.commentStories[0].choices[1].nodeId = "bridge_route"; },
      (social) => { social.commentStories[0].choices[1].optionId = "agree"; },
      (social) => { social.commentStories[0].choices.push({ nodeId: "finish", optionId: "park" }); },
      (social) => { social.commentStories[0].choices.unshift(social.commentStories[0].choices[0]); },
      (social) => { social.commentStories[0].choices[0].optionId = "later"; },
    ]) {
      const bad = structuredClone(valid);
      edit(bad.story.social);
      assert.throws(() => parseSave(game, kind, JSON.stringify(bad)), { code: "INCOMPATIBLE_STORY" });
      assert.equal(isValidStoryState(game, bad.story), false);
    }
  }
});

test("v1 rejects a local story under a post published only in a skipped main branch", async () => {
  const game = await load(({ social }) => {
    const source = social.posts.find(({ id }) => id === "park_view");
    const target = social.posts.find(({ id }) => id === "courtyard_update");
    target.comment_options = source.comment_options;
    target.comment_story = source.comment_story;
  });
  const run = await socialSession(game);
  const session = await run.open();
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  reachSocialBranch(session, run, "keep");
  run.tick();
  const state = session.getStory();
  assert.equal(state.status, "story-completed");
  assert.equal(session.getSocialPost("courtyard", "courtyard_update"), undefined);
  const record = structuredClone(createCurrentSave(game, state, savedAt));
  record.story.social.submittedComments.push({ postId: "courtyard_update", commentOptionId: "ask_route" });
  record.story.social.commentStories.push({ postId: "courtyard_update", choices: [] });
  assert.throws(() => parseSave(game, "current", JSON.stringify(record)), { code: "INCOMPATIBLE_STORY" });
  await session.flush();
});

test("an entry into a terminal node completes on the same action", async () => {
  const game = await load(({ social }) => {
    delete social.posts[3].comment_story.nodes[0].options;
  });
  const run = await socialSession(game);
  const session = await run.open();
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  session.activate({ ...courtyard, postId: "park_view" });
  const action = { ...postView(session, "park_view", "courtyard"), optionId: "ask_route" };
  assert.deepEqual(session.submitSocialComment(action), { status: "applied" });
  const view = session.getSocialPost("courtyard", "park_view");
  assert.deepEqual(view.commentStory, { status: "completed" });
  assert.deepEqual(view.commentOptions, []);
  assert.deepEqual(view.comments.map(({ text }) => text), ["Где начинается тропа?", "У главного входа."]);
  assert.deepEqual(session.continueSocialCommentStory({ ...action, nodeId: "route" }),
    { status: "rejected", reason: "COMMENT_STORY_COMPLETED" });
  await session.flush();
});

test("likes and comments respect post context, visibility, and the active passage", async () => {
  const game = await load();
  const run = await socialSession(game);
  let session = await run.open();
  session.activate(courtyard);
  const feedLike = { ...postView(session, "hello", "courtyard"), liked: true };
  assert.equal(session.setSocialPostLiked(feedLike), false);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  await session.saveSlot("slot-early");
  const before = session.getStory();
  const profileJson = run.files.get("profile");
  const writeCount = run.writes.length;
  assert.equal(session.submitSocialComment({ ...feedLike, optionId: "greeting" }).status, "rejected");
  assert.equal(session.setSocialPostLiked({ ...feedLike, postId: "courtyard_update" }), false);
  assert.equal(session.setSocialPostLiked({ ...feedLike, liked: "true" }), false);
  assert.equal(session.setSocialPostLiked(feedLike), true);
  assert.equal(session.setSocialPostLiked(feedLike), false);
  assert.equal(session.getSocialView("courtyard").feed.find(({ postId }) => postId === "hello").liked, true);
  await session.flush();
  assert.deepEqual(run.writes.slice(writeCount), ["current"]);
  assert.deepEqual(JSON.parse(run.files.get("current")).story.social.likedPostIds, ["hello"]);

  assert.equal(session.activate({ ...courtyard, postId: "hello" }), true);
  const ownComment = { ...postView(session, "hello", "courtyard"), optionId: "greeting" };
  assert.equal(session.setSocialPostLiked({ ...feedLike, liked: false }), false);
  assert.equal(session.submitSocialComment({ ...ownComment, postId: "park_view" }).status, "rejected");
  assert.equal(session.submitSocialComment({ ...ownComment, optionId: "see_you" }).status, "rejected");
  assert.equal(session.submitSocialComment(ownComment).status, "applied");
  assert.equal(session.submitSocialComment(ownComment).status, "rejected");
  assert.deepEqual(session.getSocialPost("courtyard", "hello").commentOptions, []);
  assert.deepEqual(session.getSocialPost("courtyard", "hello").comments.at(-1),
    { kind: "player", key: "hello/initial/greeting", optionId: "greeting", text: "Привет!" });
  assert.equal(session.getSocialPost("lantern", "notice"), undefined);
  const { social } = session.getStory();
  assert.deepEqual(session.getStory(), { ...before, social });
  assert.deepEqual(social, { ...before.social, likedPostIds: ["hello"],
    submittedComments: [{ postId: "hello", commentOptionId: "greeting" }] });
  assert.equal(session.getView().socialNotification, undefined);
  assert.equal(run.callbacks.size, 0);
  await session.flush();
  assert.equal(run.files.get("profile"), profileJson);
  assert.deepEqual(JSON.parse(run.files.get("current")).story.social.submittedComments, social.submittedComments);
  await session.saveSlot("slot-late");
  const lateJson = run.files.get("slot-late");

  session = await run.open();
  assert.equal(session.activate({ ...courtyard, postId: "park_view" }), true);
  assert.deepEqual(session.getSocialPost("courtyard", "park_view").commentOptions,
    [{ id: "ask_route", text: "Где начинается тропа?" }]);
  assert.equal(session.submitSocialComment({ ...postView(session, "park_view", "courtyard"), optionId: "greeting" }).status, "rejected");
  session.activate({ ...courtyard, postId: "hello" });
  assert.equal(session.submitSocialComment(ownComment).status, "rejected");
  assert.equal(session.getSocialPost("courtyard", "hello").liked, true);
  const unlike = { ...postView(session, "hello", "courtyard"), liked: false };
  assert.equal(session.setSocialPostLiked(unlike), true);
  assert.equal(session.setSocialPostLiked(unlike), false);
  assert.deepEqual(session.getStory().social.submittedComments, social.submittedComments);
  await session.flush();
  assert.deepEqual(JSON.parse(run.files.get("current")).story.social.likedPostIds, []);

  session.activate(lantern);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "lantern", "lantern_editor")), true);
  assert.deepEqual(session.getSocialPost("lantern", "notice").comments.map(({ id }) => id), ["greeting"]);
  session.activate({ ...lantern, postId: "notice" });
  const notice = { ...postView(session, "notice"), optionId: "greeting" };
  assert.equal(session.submitSocialComment({ ...notice, appId: "courtyard", postId: "hello" }).status, "rejected");
  assert.equal(session.submitSocialComment(notice).status, "applied");
  assert.equal(session.submitSocialComment({ ...notice, optionId: "see_you" }).status, "rejected");
  assert.deepEqual(session.getSocialPost("lantern", "notice").comments.at(-1),
    { kind: "player", key: "notice/initial/greeting", optionId: "greeting", text: "Спасибо за приглашение!" });
  assert.equal(session.getSocialPost("courtyard", "hello").liked, false);

  reachSocialBranch(session, run);
  for (const id of ["publish_walk", "publish_update", "repeat_update", "finish_shared"]) {
    assert.equal(session.getStory().cursor.commandId, id);
    run.tick();
  }
  assert.equal(session.getStory().status, "story-completed");
  assert.deepEqual(session.getSocialPost("lantern", "notice").comments.map(({ kind, id }) => id ?? kind),
    ["greeting", "owl_note", "player"]);
  assert.equal(session.getStory().social.subscribedProfileIds.includes("night_lantern"), false);
  session.activate(lantern);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "lantern", "night_lantern")), true);
  assert.equal(session.activate({ ...lantern, postId: "walk" }), true);
  const walk = { ...postView(session), optionId: "greeting" };
  assert.equal(session.submitSocialComment({ ...walk, postId: "notice" }).status, "rejected");
  assert.equal(session.submitSocialComment(walk).status, "applied");
  assert.equal(session.setSocialPostLiked({ ...walk, liked: true }), true);
  assert.equal(session.getStory().status, "story-completed");
  assert.equal(run.callbacks.size, 0);
  await session.flush();

  const collection = session.getCollection();
  const switching = session.loadSlot("slot-early");
  assert.equal(session.setSocialPostLiked({ ...walk, liked: false }), false);
  await switching;
  assert.deepEqual(session.getStory().social.likedPostIds, []);
  assert.deepEqual(session.getStory().social.submittedComments, []);
  assert.deepEqual(session.getCollection(), collection);
  session.activate({ ...courtyard, postId: "hello" });
  assert.equal(session.submitSocialComment(ownComment).status, "rejected");
  await session.loadSlot("slot-late");
  assert.deepEqual(session.getStory().social.submittedComments, social.submittedComments);
  assert.deepEqual(session.getStory().social.likedPostIds, ["hello"]);
  session.activate({ ...courtyard, postId: "hello" });
  const beforeNew = { ...postView(session, "hello", "courtyard"), liked: false };
  const ending = session.startNewStory();
  assert.equal(session.setSocialPostLiked(beforeNew), false);
  await ending;
  assert.deepEqual(session.getStory(), createInitialStoryState(game));
  assert.deepEqual(session.getCollection(), collection);
  assert.equal(run.files.get("slot-late"), lateJson);
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  session.activate({ ...courtyard, postId: "hello" });
  assert.equal(session.setSocialPostLiked({ ...beforeNew, liked: true }), false);
  await session.flush();
});

test("interaction facts use the existing autosave retry and save validation", async () => {
  const game = await load();
  const run = await socialSession(game);
  const session = await run.open();
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  await session.flush();
  const previous = run.files.get("current");
  session.activate({ ...courtyard, postId: "hello" });
  const hello = postView(session, "hello", "courtyard");
  run.failNextCurrent();
  assert.equal(session.setSocialPostLiked({ ...hello, liked: true }), true);
  await assert.rejects(session.flush(), /current write failed/);
  assert.equal(run.files.get("current"), previous);
  assert.equal(session.submitSocialComment({ ...hello, optionId: "greeting" }).status, "applied");
  await session.retryAutosave();
  await session.flush();
  assert.deepEqual((await run.open()).getStory(), session.getStory());

  reachSocialBranch(session, run, "keep");
  run.tick();
  session.activate(lantern);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "lantern", "night_lantern")), true);
  assert.equal(session.activate({ ...lantern, postId: "walk" }), false);
  assert.equal(session.setSocialPostLiked({ ...postView(session), liked: true }), false);
  for (const record of [
    createCurrentSave(game, session.getStory(), savedAt),
    createSlotSave(game, "slot-test", session.getStory(), savedAt),
  ]) {
    const old = structuredClone(record);
    delete old.story.social.likedPostIds;
    delete old.story.social.submittedComments;
    delete old.story.social.commentStories;
    assert.deepEqual(parseSave(game, record.kind, JSON.stringify(old)).story.social,
      { ...record.story.social, likedPostIds: [], submittedComments: [], commentStories: [] });
    for (const edit of [
      (state) => { delete state.likedPostIds; },
      (state) => { delete state.submittedComments; },
      (state) => { state.likedPostIds = null; },
      (state) => { state.likedPostIds = ["hello", "hello"]; },
      (state) => { state.likedPostIds = ["walk"]; },
      (state) => { state.likedPostIds = ["notice"]; },
      (state) => { state.likedPostIds = ["unknown"]; },
      (state) => { state.submittedComments = {}; },
      (state) => { state.submittedComments.push(state.submittedComments[0]); },
      (state) => { state.submittedComments[0].text = "Подменённый текст"; },
      (state) => { state.submittedComments[0].commentOptionId = "see_you"; },
      (state) => { state.submittedComments[0].postId = "walk"; },
      (state) => { state.submittedComments[0].postId = "notice"; },
      (state) => { state.submittedComments[0].postId = "park_view"; },
      (state) => { state.submittedComments[0].postId = "unknown"; },
    ]) {
      const bad = structuredClone(record);
      edit(bad.story.social);
      assert.throws(() => parseSave(game, record.kind, JSON.stringify(bad)), { code: "INCOMPATIBLE_STORY" });
    }
  }
});

test("subscription checks the active network and context token, then the gallery follows the scenario in chat", async () => {
  const game = await load();
  const run = await socialSession(game);
  const session = await run.open();
  const initial = session.getStory();
  assert.deepEqual(initial.social.subscribedProfileIds, []);
  assert.deepEqual(session.getCollection().openedMediaIds, []);
  assert.deepEqual(session.getSocialView("lantern").catalog.map(({ id }) => id), ["lantern_editor"]);
  assert.deepEqual(session.getSocialView("courtyard").catalog.map(({ subscribed }) => subscribed), [false]);
  assert.deepEqual(session.getSocialView("courtyard").feed, []);

  session.activate(messenger);
  const [bootstrap] = run.callbacks.keys();
  assert.equal(session.activate(courtyard), true);
  const stale = subscription(session);
  bootstrap();
  assert.equal(run.callbacks.size, 0);
  assert.equal(session.activate({ screen: "social", appId: "unknown" }), false);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "courtyard", "night_lantern")), false);
  session.activate(lantern);
  assert.equal(session.subscribeToSocialProfile(stale), false);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "lantern", "night_lantern")), false);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "lantern", "mira_courtyard")), false);
  session.activate({ screen: "blocked" });
  assert.equal(session.subscribeToSocialProfile(stale), false);
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(stale), false);
  assert.strictEqual(session.getStory(), initial);

  const action = subscription(session);
  assert.equal(session.subscribeToSocialProfile(action), true);
  const subscribed = session.getStory();
  assert.deepEqual(subscribed, { ...initial, social: { ...initial.social, subscribedProfileIds: ["mira_courtyard"] } });
  assert.equal(session.subscribeToSocialProfile(action), false);
  assert.strictEqual(session.getStory(), subscribed);
  assert.equal(run.callbacks.size, 0);
  await session.flush();
  assert.deepEqual(run.writes, ["profile", "current"]);
  assert.deepEqual(session.getCollection().openedMediaIds, ["park", "bridge"]);
  assert.deepEqual(session.getSocialView("courtyard").subscriptions.map(({ id }) => id), ["mira_courtyard"]);
  assert.deepEqual(session.getSocialView("courtyard").catalog.map(({ subscribed }) => subscribed), [true]);
  assert.deepEqual(session.getSocialView("courtyard").feed.map(({ postId }) => postId), ["hello", "park_view"]);
  assert.deepEqual(session.getSocialView("lantern").feed, []);
  assert.equal(session.getGalleryResource("bridge").gallery_group, "Прогулка");
  assert.equal(session.getGalleryResource("clouds"), undefined);
  assert.equal(session.getGalleryResource("bench"), undefined);

  reachSocialBranch(session, run);
  assert.equal(session.getStory().cursor.commandId, "publish_walk");
  run.tick();
  assert.deepEqual(session.getCollection().openedMediaIds, ["park", "bridge"]);
  assert.equal(session.getView().socialNotification, undefined);
  // The pending publication is cancelled in social context, even with an active subscription.
  const [pausedPublication] = run.callbacks.keys();
  session.activate(courtyard);
  pausedPublication();
  assert.equal(run.callbacks.size, 0);
  assert.equal(session.getStory().cursor.commandId, "publish_update");
  assert.equal(session.getView().socialNotification, undefined);
  session.activate(chat("park_chat"));
  await session.flush();
  const beforePublication = run.writes.length;
  run.tick();
  assert.deepEqual(session.getCollection().openedMediaIds, ["park", "bridge", "fountain"]);
  assert.equal(session.getGalleryResource("fountain").mimeType, "image/gif");
  assert.equal(session.getGalleryResource("fountain").nsfw, true);
  assert.equal(session.getGalleryResource("bench"), undefined);
  assert.equal(session.getView().context.screen, "chat");
  assert.deepEqual(session.getStory().social.subscribedProfileIds, ["mira_courtyard"]);
  assert.deepEqual(session.getSocialView("lantern").subscriptions, []);
  assert.deepEqual(session.getSocialView("courtyard").feed.map(({ postId }) => postId), ["courtyard_update", "hello", "park_view"]);
  await session.flush();
  assert.deepEqual(run.writes.slice(beforePublication), ["profile", "current"]);
  const writes = run.writes.length;
  run.tick(); // Duplicate publication changes the cursor but cannot change the collection or timestamp.
  await session.flush();
  assert.deepEqual(run.writes.slice(writes), ["current"]);
  assert.deepEqual(session.getCollection().openedMediaIds, ["park", "bridge", "fountain"]);
  assert.equal(getSocialPublicationTime(game.social, session.getStory().social, "courtyard", "courtyard_update"), startMinutes + 7);
  run.tick();
  assert.equal(session.getStory().status, "story-completed");
  assert.equal(run.callbacks.size, 0);
});

test("late subscription after completion opens all eligible media; older slots and new games keep global openings", async () => {
  const game = await load();
  const run = await socialSession(game);
  let session = await run.open();
  await session.saveSlot("slot-early");
  const earlyJson = run.files.get("slot-early");

  reachSocialBranch(session, run);
  for (const id of ["publish_walk", "publish_update", "repeat_update", "finish_shared"]) {
    assert.equal(session.getStory().cursor.commandId, id);
    run.tick();
  }
  const done = session.getStory();
  assert.equal(session.getView().socialNotification, undefined);
  assert.deepEqual(session.getCollection().openedMediaIds, ["park"]); // The chat already delivered this image.
  assert.deepEqual(session.getSocialView("courtyard").feed, []);
  assert.equal(done.status, "story-completed");
  session.activate(courtyard);
  const stale = subscription(session);
  assert.equal(session.subscribeToSocialProfile(stale), true);
  assert.equal(session.getView().socialNotification, undefined);
  assert.deepEqual(session.getStory().cursor, done.cursor);
  assert.equal(session.getStory().storyMinutes, done.storyMinutes);
  assert.equal(run.callbacks.size, 0);
  await session.flush();
  await session.saveSlot("slot-late");
  const lateJson = run.files.get("slot-late");

  // A pure repository read accepts the subscription but does not restore a missing global profile.
  run.files.delete("profile");
  const current = await run.repository.read(game, { kind: "current", gameId: game.manifest.id });
  assert.deepEqual(current.story.social.subscribedProfileIds, ["mira_courtyard"]);
  assert.equal(run.files.has("profile"), false);
  const before = run.writes.length;
  session = await run.open();
  assert.deepEqual(session.getCollection().openedMediaIds, ["park", "bridge", "fountain"]);
  await session.flush();
  assert.deepEqual(run.writes.slice(before), ["profile"]);
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(stale), false);

  const beforeSwitch = subscription(session, "courtyard", "mira_courtyard");
  const switching = session.loadSlot("slot-early");
  assert.equal(session.subscribeToSocialProfile(beforeSwitch), false);
  await switching;
  assert.deepEqual(session.getStory().social.subscribedProfileIds, []);
  assert.deepEqual(session.getCollection().openedMediaIds, ["park", "bridge", "fountain"]);
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(beforeSwitch), false);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  await session.flush();

  reachSocialBranch(session, run, "keep");
  run.tick();
  assert.deepEqual(session.getStory().visitedEpisodeIds, ["social", "quiet"]);
  assert.equal(session.getView().socialNotification, undefined);
  assert.deepEqual(session.getSocialView("courtyard").feed.map(({ postId }) => postId), ["hello", "park_view"]);
  assert.deepEqual(session.getCollection().openedMediaIds, ["park", "bridge", "fountain"]);
  await session.flush();
  await session.loadSlot("slot-late");
  assert.deepEqual(session.getStory().social.subscribedProfileIds, ["mira_courtyard"]);
  await session.startNewStory();
  assert.deepEqual(session.getStory(), createInitialStoryState(game));
  assert.deepEqual(session.getCollection().openedMediaIds, ["park", "bridge", "fountain"]);
  assert.equal(run.files.get("slot-early"), earlyJson);
  assert.equal(run.files.get("slot-late"), lateJson);
});

test("subscription persists profile before current and retries the latest snapshots after a failed write", async () => {
  const game = await load();
  const run = await socialSession(game);
  const session = await run.open();
  await session.saveSlot("slot-empty");
  const previous = run.writes.length;
  session.activate(courtyard);
  run.failNextProfile();
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  await assert.rejects(session.flush(), /profile write failed/);
  assert.equal(session.getAutosaveStatus().status, "error");
  assert.deepEqual(run.writes.slice(previous), ["profile"]);
  assert.equal(run.files.has("current"), false);
  assert.deepEqual(session.getCollection().openedMediaIds, ["park", "bridge"]);
  assert.deepEqual(session.getStory().social.subscribedProfileIds, ["mira_courtyard"]);

  session.activate(lantern);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "lantern", "lantern_editor")), true);
  assert.deepEqual(run.writes.slice(previous), ["profile"]);
  await session.retryAutosave();
  assert.deepEqual(run.writes.slice(previous), ["profile", "profile", "current"]);
  assert.deepEqual(JSON.parse(run.files.get("current")).story.social.subscribedProfileIds, ["mira_courtyard", "lantern_editor"]);
  assert.deepEqual(JSON.parse(run.files.get("profile")).collection.openedMediaIds, ["park", "bridge"]);
  assert.deepEqual(session.getSocialView("lantern").feed.map(({ postId }) => postId), ["notice"]);

  await session.saveSlot("slot-subscribed");
  const slot = run.files.get("slot-subscribed");
  await session.loadSlot("slot-empty");
  run.files.delete("profile");
  const resumed = await run.open();
  assert.deepEqual(resumed.getCollection().openedMediaIds, []);
  const beforeLoad = run.writes.length;
  await resumed.loadSlot("slot-subscribed");
  assert.deepEqual(run.writes.slice(beforeLoad), ["profile", "current"]);
  assert.deepEqual(resumed.getCollection().openedMediaIds, ["park", "bridge"]);
  assert.equal(run.files.get("slot-subscribed"), slot);
});

test("publication notifications follow committed chat steps and are scoped to one playthrough", async () => {
  const game = await load(({ game }) => {
    game.chapters.flatMap(({ episodes }) => episodes)
      .find(({ id }) => id === "with_publication").file = "with-notifications.json";
  });
  const run = await socialSession(game);
  const session = await run.open();
  const notification = () => session.getView().socialNotification;
  assert.equal(notification(), undefined);
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  assert.equal(notification(), undefined);

  reachSocialBranch(session, run);
  assert.equal(notification(), undefined); // The earlier publication was made while its profile was hidden.
  session.activate(lantern);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "lantern", "night_lantern")), true);
  assert.equal(notification(), undefined); // Unlocking and subscribing cannot replay the earlier publication.
  await session.saveSlot("slot-before-publications");
  session.activate(chat("park_chat"));
  run.tick(); // Repeating an initially published post does not notify.
  assert.equal(notification(), undefined);
  const [publishWalk] = run.callbacks.keys();
  run.tick();
  const first = notification();
  assert.deepEqual(first, {
    key: first.key, appId: "lantern", postId: "walk", profileId: "night_lantern",
    publishedAtMinutes: startMinutes + 7, title: "Фонарь · @night_owl",
  });
  assert.equal(Object.isFrozen(first), true);
  await session.flush();
  run.tick();
  const second = notification();
  assert.deepEqual(second, {
    key: second.key, appId: "courtyard", postId: "courtyard_update", profileId: "mira_courtyard",
    publishedAtMinutes: startMinutes + 7, title: "Двор · @mira_walks",
  });
  assert.notEqual(first.key, second.key);
  publishWalk(); // A callback from a completed step cannot replace a newer notification.
  assert.equal(session.dismissSocialNotification(first.key), false);
  assert.equal(session.activateSocialNotification(first.key), undefined);
  assert.strictEqual(notification(), second);
  session.activate(messenger);
  assert.strictEqual(notification(), second);
  session.activate(chat("park_chat"));
  run.tick(); // Repeating a new post keeps the existing key.
  assert.strictEqual(notification(), second);
  run.tick();
  assert.equal(session.getStory().status, "story-completed");
  assert.strictEqual(notification(), second);
  await session.saveSlot("slot-after-publications");
  assert.equal((await run.open()).getView().socialNotification, undefined);

  const story = session.getStory();
  const collection = session.getCollection();
  const writes = run.writes.length;
  const revision = session.getRevision();
  const author = game.social.profiles.find(({ id }) => id === second.profileId);
  author.app_id = "lantern";
  assert.equal(session.activateSocialNotification(second.key), undefined);
  assert.strictEqual(notification(), second);
  author.app_id = "courtyard";
  assert.deepEqual(session.activateSocialNotification(second.key), { appId: "courtyard", postId: "courtyard_update" });
  assert.equal(session.getRevision(), revision + 1);
  assert.equal(notification(), undefined);
  assert.equal(session.activateSocialNotification(second.key), undefined);
  assert.strictEqual(session.getStory(), story);
  assert.strictEqual(session.getCollection(), collection);
  assert.deepEqual(session.getView().context, chat("park_chat"));
  await session.flush();
  assert.equal(run.writes.length, writes);

  await session.loadSlot("slot-before-publications");
  assert.equal(notification(), undefined);
  session.activate(chat("park_chat"));
  run.tick();
  run.tick();
  const replay = notification();
  assert.equal(replay.postId, first.postId);
  assert.notEqual(replay.key, first.key);
  assert.equal(session.activateSocialNotification(first.key), undefined);
  assert.equal(session.dismissSocialNotification(first.key), false);
  assert.equal(session.dismissSocialNotification(replay.key), true);
  assert.equal(notification(), undefined);
  run.tick();
  const switchingKey = notification().key;
  const switching = session.loadSlot("slot-after-publications");
  assert.equal(session.activateSocialNotification(switchingKey), undefined);
  assert.equal(session.dismissSocialNotification(switchingKey), false);
  await switching;
  assert.equal(notification(), undefined);
  assert.equal(session.activateSocialNotification(switchingKey), undefined);

  await session.loadSlot("slot-before-publications");
  session.activate(chat("park_chat"));
  run.tick();
  run.tick();
  const beforeNew = notification().key;
  await session.startNewStory();
  assert.equal(notification(), undefined);
  assert.equal(session.activateSocialNotification(beforeNew), undefined);
});

test("autosave failure and retry do not replay publication notifications", async () => {
  const game = await load();
  const run = await socialSession(game);
  const session = await run.open();
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  reachSocialBranch(session, run);
  run.tick(); // Unsubscribed network.
  await session.flush();
  run.failNextProfile();
  run.tick(); // The new post unlocks collectible media and the story step commits in memory.
  const notification = session.getView().socialNotification;
  assert.equal(notification.postId, "courtyard_update");
  await assert.rejects(session.flush(), /profile write failed/);
  assert.strictEqual(session.getView().socialNotification, notification);
  assert.equal(session.dismissSocialNotification(notification.key), true);
  await session.retryAutosave();
  assert.equal(session.getView().socialNotification, undefined);
  assert.equal((await run.open()).getView().socialNotification, undefined);
  run.tick(); // Repeating the publication after dismissal cannot produce a new notification.
  assert.equal(session.getView().socialNotification, undefined);
  await session.flush();
});

function loadActionWaits(edit = () => {}) {
  return load(({ game, "with-action-waits": episode }) => {
    game.chapters[0].episodes.find(({ id }) => id === episode.id).file = "with-action-waits.json";
    edit(episode.commands);
  });
}

for (const [label, edit] of [
  ["missing chat", (commands) => { delete commands[2].chat_id; }],
  ["missing action", (commands) => { delete commands[2].action; }],
  ["invalid command ID", (commands) => { commands[2].id = "A B"; }],
  ["unknown action", (commands) => { commands[2].action.type = "react"; }],
  ["wrong target field", (commands) => { commands[4].action = { type: "view_social_post", app_id: "lantern", profile_id: "night_lantern" }; }],
  ["additional target field", (commands) => { commands[2].action.post_id = "hello"; }],
  ["extra command field", (commands) => { commands[2].delay_ms = 10; }],
  ["URL in action", (commands) => { commands[4].action.url = "https://example.org"; }],
  ["action array", (commands) => { commands[2].action = [commands[2].action]; }],
]) {
  test(`action wait schema rejects ${label}`, async () => {
    await assert.rejects(loadActionWaits(edit), { code: "INVALID_STRUCTURE", file: "with-action-waits.json" });
  });
}

for (const [label, index, field, value, code, path] of [
  ["unknown chat", 2, "chat_id", "missing", "UNKNOWN_CHAT", "chat_id"],
  ["unknown network", 2, "app_id", "missing", "UNKNOWN_SOCIAL_APP", "action/app_id"],
  ["unknown profile", 2, "profile_id", "missing", "UNKNOWN_SOCIAL_PROFILE", "action/profile_id"],
  ["unknown post", 4, "post_id", "missing", "UNKNOWN_SOCIAL_POST", "action/post_id"],
  ["profile in another network", 2, "app_id", "lantern", "SOCIAL_APP_MISMATCH", "action/profile_id"],
  ["post in another network", 4, "app_id", "courtyard", "SOCIAL_APP_MISMATCH", "action/post_id"],
  ["duplicate command ID", 2, "id", "offer_post", "DUPLICATE_ID", "id"],
]) {
  test(`action wait validation rejects ${label}`, async () => {
    await assert.rejects(loadActionWaits((commands) => {
      const command = commands[index];
      (field === "id" || field === "chat_id" ? command : command.action)[field] = value;
    }), (error) => {
      assert.ok(error instanceof GamePackageValidationError);
      assert.deepEqual(error.errors.map(({ code, file, fieldPath }) => [code, file, fieldPath]),
        [[code, "with-action-waits.json", `/commands/${index}/${path}`]]);
      return true;
    });
  });
}

test("action wait loading checks references without assuming route availability", async () => {
  const game = await loadActionWaits((commands) => {
    commands[2].action = { type: "subscribe_social_profile", app_id: "lantern", profile_id: "night_lantern" };
    commands[4].action = { type: "view_social_post", app_id: "courtyard", post_id: "courtyard_update" };
  });
  const state = createInitialStoryState(game);
  assert.equal(state.social.availableProfileIds.includes("night_lantern"), false);
  assert.equal(state.social.publications.some(({ postId }) => postId === "courtyard_update"), false);
});

function postView(session, postId = "walk", appId = "lantern") {
  return { appId, postId, contextToken: session.getView().socialContextToken };
}

test("action waits resume once in the explicit chat and persist voluntary facts before the gate advances", async () => {
  const game = await loadActionWaits((commands) => {
    for (const command of commands.filter(({ action }) => action?.type === "view_social_post")) command.chat_id = "other_chat";
  });
  const run = await socialSession(game);
  let session = await run.open();
  session.setSettings({ ...session.getSettings(), autoReplies: true });
  reachSocialBranch(session, run);
  run.tick();
  run.tick(1000);
  const gate = session.getStory();
  assert.equal(gate.cursor.commandId, "wait_subscription");
  assert.deepEqual(stepStory(game, gate, gate.cursor), { status: "waiting", state: gate });
  assert.equal(run.callbacks.size, 0);
  assert.equal(session.accelerate(gate.cursor), false);
  assert.equal(session.send(gate.cursor), false);
  assert.equal(session.selectChoice(gate.cursor, "share"), false);
  const shortcut = session.getView().actionWait;
  assert.equal(shortcut.status, "required");
  assert.deepEqual(session.getActionWaitDestination(shortcut), { kind: "profile", appId: "courtyard", profileId: "mira_courtyard" });
  await session.saveSlot("slot-before-actions");
  session.activate(lantern);
  assert.equal(session.getActionWaitDestination(shortcut), undefined);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "lantern", "lantern_editor")), true);
  assert.equal(session.getView().actionWait.status, "required");
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  assert.deepEqual(session.getStory().cursor, gate.cursor);
  assert.equal(run.callbacks.size, 0);
  assert.equal(session.getView().actionWait.status, "satisfied");
  await session.flush();
  session.activate(chat("park_chat"));
  const [cancelledGate] = run.callbacks.keys();
  session.activate({ screen: "gallery" });
  cancelledGate();
  assert.deepEqual(session.getStory().cursor, gate.cursor);
  session.activate(chat("park_chat"));
  run.tick();
  assert.equal(session.getStory().cursor.commandId, "mention_lantern");
  assert.equal(session.getStory().messages.length, gate.messages.length);
  assert.equal(stepStory(game, session.getStory(), gate.cursor).reason, "STALE_CURSOR");
  run.tick(1000);

  const viewing = session.getStory();
  assert.equal(viewing.cursor.commandId, "wait_view");
  assert.equal(session.getView().route.chat.id, "other_chat");
  assert.equal(session.getView().route.waitingForChat, true);
  assert.equal(run.callbacks.size, 0);
  session.activate(chat("other_chat"));
  const viewShortcut = session.getView().actionWait;
  assert.equal(viewShortcut.action.post_id, "walk");
  assert.deepEqual(session.getActionWaitDestination(viewShortcut), { kind: "profile", appId: "lantern", profileId: "night_lantern" });
  session.activate(lantern);
  assert.equal(session.getSocialPost("lantern", "walk"), undefined);
  assert.equal(session.confirmSocialPostView(postView(session)), false);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "lantern", "night_lantern")), true);
  assert.ok(session.getGalleryResource("fountain"));
  assert.deepEqual(session.getStory().social.viewedPostIds, []);
  assert.ok(session.getSocialPost("lantern", "walk"));
  assert.equal(session.getSocialPost("courtyard", "walk"), undefined);
  assert.ok(session.getSocialAttachment("lantern", "walk", "fountain"));
  assert.deepEqual(session.getStory().social.viewedPostIds, []);
  const staleView = postView(session);
  session.activate(chat("other_chat"));
  const validShortcut = session.getView().actionWait;
  assert.equal(session.getActionWaitDestination(viewShortcut), undefined);
  assert.deepEqual(session.getActionWaitDestination(validShortcut), { kind: "post", appId: "lantern", postId: "walk" });
  session.activate(lantern);
  assert.equal(session.confirmSocialPostView(staleView), false);
  assert.equal(session.confirmSocialPostView(postView(session, "walk", "courtyard")), false);
  assert.equal(session.confirmSocialPostView(postView(session, "courtyard_update")), false);
  assert.equal(session.activate({ ...lantern, postId: "walk" }), true);
  const action = postView(session);
  assert.equal(session.setSocialPostLiked({ ...action, liked: true }), true);
  assert.equal(session.submitSocialComment({ ...action, optionId: "greeting" }).status, "applied");
  assert.equal(session.getView().actionWait.status, "required");
  assert.equal(session.getStory().cursor.commandId, "wait_view");
  assert.deepEqual(session.getStory().social.viewedPostIds, []);
  session.activate(chat("other_chat"));
  assert.equal(run.callbacks.size, 0);
  assert.equal(session.submitSocialComment({ ...action, optionId: "greeting" }).status, "rejected");
  session.activate({ ...lantern, postId: "walk" });
  await session.flush();
  run.failNextCurrent();
  const beforeView = session.getStory();
  const collection = session.getCollection();
  assert.equal(session.confirmSocialPostView(postView(session)), true);
  assert.equal(session.confirmSocialPostView(postView(session)), false);
  assert.deepEqual(session.getStory(), {
    ...beforeView, social: { ...beforeView.social, viewedPostIds: ["walk"] },
  });
  assert.strictEqual(session.getCollection(), collection);
  assert.equal(run.callbacks.size, 0);
  await assert.rejects(session.flush(), /current write failed/);
  assert.deepEqual(JSON.parse(run.files.get("current")).story.social.viewedPostIds, []);
  await session.retryAutosave();
  await session.saveSlot("slot-viewed-on-gate");
  const persisted = run.files.get("current");
  const writes = run.writes.length;
  session = await run.open();
  assert.equal(run.writes.length, writes);
  assert.equal(run.files.get("current"), persisted);
  assert.equal(session.getView().context.screen, "home");
  assert.equal(session.getView().actionWait.status, "satisfied");
  assert.equal(session.getActionWaitDestination(validShortcut), undefined);
  session.activate(chat("park_chat"));
  assert.equal(run.callbacks.size, 0);
  session.activate(chat("other_chat"));
  run.tick();
  assert.equal(session.getStory().cursor.commandId, "wait_view_again");
  await session.flush();
  assert.equal(JSON.parse(run.files.get("current")).story.cursor.commandId, "wait_view_again");
  run.tick();
  assert.equal(session.getStory().cursor.commandId, "finish_shared");
  run.tick(); // A control command after a cross-chat gate uses that gate's chat.
  assert.equal(session.getStory().status, "story-completed");
  assert.equal(session.getStory().storyMinutes, gate.storyMinutes);
  assert.equal(run.callbacks.size, 0);
  await session.flush();
  const completed = JSON.parse(run.files.get("current"));
  for (const change of [
    (social) => { delete social.viewedPostIds; },
    (social) => { social.viewedPostIds = ["walk", "walk"]; },
    (social) => { social.viewedPostIds = ["walk", 1]; },
    (social) => { social.viewedPostIds = ["walk", "missing"]; },
    (social) => { social.viewedPostIds = ["walk", "courtyard_update"]; },
    (social) => { social.subscribedProfileIds = ["lantern_editor", "night_lantern"]; },
  ]) {
    const forged = structuredClone(completed);
    change(forged.story.social);
    assert.throws(() => parseSave(game, "current", JSON.stringify(forged)), { code: "INCOMPATIBLE_STORY" });
  }
  const latePublication = await loadActionWaits((commands) => {
    const [publish] = commands.splice(0, 1);
    commands.splice(-1, 0, publish);
    for (const command of commands.filter(({ action }) => action?.type === "view_social_post")) command.chat_id = "other_chat";
  });
  assert.throws(() => parseSave(latePublication, "current", JSON.stringify(completed)), { code: "INCOMPATIBLE_STORY" });
  // A different post remains viewable after the finale without creating a story tick.
  session.activate(lantern);
  assert.equal(session.confirmSocialPostView(postView(session, "notice")), true);
  assert.equal(session.getStory().status, "story-completed");
  assert.equal(run.callbacks.size, 0);

  await session.loadSlot("slot-before-actions");
  assert.equal(session.getView().actionWait.status, "required");
  assert.deepEqual(session.getStory().social.viewedPostIds, []);
  assert.deepEqual(session.getStory().social.subscribedProfileIds, []);
  assert.ok(session.getGalleryResource("fountain"));
  await session.loadSlot("slot-viewed-on-gate");
  assert.equal(session.getStory().cursor.commandId, "wait_view");
  assert.equal(session.getView().actionWait.status, "satisfied");
  await session.startNewStory();
  assert.deepEqual(session.getStory().social.viewedPostIds, []);
  assert.ok(session.getGalleryResource("fountain"));
});

test("viewing before the wait counts, while notification activation and an unchosen route do not", async () => {
  const game = await loadActionWaits();
  const run = await socialSession(game);
  const session = await run.open();
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  reachSocialBranch(session, run);
  session.activate(lantern);
  assert.equal(session.subscribeToSocialProfile(subscription(session, "lantern", "night_lantern")), true);
  session.activate(chat("park_chat"));
  run.tick();
  const notification = session.getView().socialNotification;
  assert.deepEqual(session.activateSocialNotification(notification.key), { appId: "lantern", postId: "walk" });
  assert.deepEqual(session.getStory().social.viewedPostIds, []);
  session.activate(lantern);
  assert.equal(session.confirmSocialPostView(postView(session)), true);
  session.activate(chat("park_chat"));
  run.tick(1000);
  assert.equal(session.getView().actionWait.status, "satisfied");
  run.tick();
  run.tick(1000);
  assert.equal(session.getView().actionWait.status, "satisfied");
  run.tick();
  run.tick();
  run.tick();
  assert.equal(session.getStory().status, "story-completed");
  await session.startNewStory();
  reachSocialBranch(session, run, "keep");
  run.tick();
  assert.equal(session.getStory().status, "story-completed");
  const forged = createCurrentSave(game, session.getStory(), savedAt);
  const legacy = structuredClone(forged);
  delete legacy.story.social.viewedPostIds;
  assert.deepEqual(parseSave(game, "current", JSON.stringify(legacy)).story, session.getStory());
  const impossible = structuredClone(forged);
  impossible.story.social.subscribedProfileIds = ["night_lantern"];
  impossible.story.social.viewedPostIds = ["walk"];
  assert.throws(() => parseSave(game, "current", JSON.stringify(impossible)), { code: "INCOMPATIBLE_STORY" });
});

test("an unpublished required post produces a stable author diagnostic without ticking", async () => {
  const game = await loadActionWaits((commands) => {
    const [publish] = commands.splice(0, 1);
    commands.splice(-1, 0, publish);
    commands.splice(1, 1); // Reach the view gate without the preceding subscription gate.
  });
  const run = await socialSession(game);
  const session = await run.open();
  reachSocialBranch(session, run);
  run.tick(1000);
  run.tick(1000);
  const state = session.getStory();
  assert.deepEqual(stepStory(game, state, state.cursor), { status: "rejected", reason: "ACTION_WAIT_TARGET_UNAVAILABLE", state });
  assert.deepEqual(session.getView().route, { status: "blocked", reason: "ACTION_WAIT_TARGET_UNAVAILABLE" });
  assert.equal(session.getView().actionWait, undefined);
  assert.equal(run.callbacks.size, 0);
  const old = structuredClone(createCurrentSave(game, state, savedAt));
  delete old.story.social.viewedPostIds;
  assert.deepEqual(parseSave(game, "current", JSON.stringify(old)).story, state);
});

test("the first command can wait in a group and resume across the episode boundary", async () => {
  const game = await load(({ episode, characters, chats }) => {
    characters.push({ id: "guest", display_name: "Гость" });
    chats.find(({ id }) => id === "other_chat").member_ids.push("guest");
    episode.commands = [{
      id: "first_wait", type: "wait_for_action", chat_id: "other_chat",
      action: { type: "subscribe_social_profile", app_id: "courtyard", profile_id: "mira_courtyard" },
    }];
  });
  const run = await socialSession(game);
  const session = await run.open();
  session.activate(messenger);
  assert.equal(session.getView().route.chat.id, "other_chat");
  assert.equal(run.callbacks.size, 0);
  session.activate(courtyard);
  assert.equal(session.subscribeToSocialProfile(subscription(session)), true);
  session.activate(chat("park_chat"));
  assert.equal(run.callbacks.size, 0);
  session.activate(chat("other_chat"));
  run.tick();
  assert.equal(session.getStory().status, "episode-completed");
  assert.deepEqual(session.getStory().messages, []);
  await session.saveSlot("slot-boundary");
  await session.loadSlot("slot-boundary");
  assert.equal(run.callbacks.size, 0);
  session.activate(messenger);
  assert.equal(run.callbacks.size, 0);
  session.activate(chat("other_chat"));
  run.tick();
  assert.equal(session.getStory().cursor.episodeId, "with_publication");
  assert.equal(session.getStory().cursor.commandId, "publish_walk");
});

test("an inaccessible profile or chat produces a diagnostic without disclosing the target", async () => {
  for (const [chatId, reason] of [["park_chat", "ACTION_WAIT_TARGET_UNAVAILABLE"], ["other_chat", "CHAT_LOCKED"]]) {
    const game = await load(({ game, episode }) => {
      game.initial_chat_ids = ["park_chat"];
      episode.commands = [{
        id: "hidden_target", type: "wait_for_action", chat_id: chatId,
        action: { type: "subscribe_social_profile", app_id: "lantern", profile_id: "night_lantern" },
      }];
    });
    const run = await socialSession(game);
    const session = await run.open();
    session.activate(chat("park_chat"));
    assert.deepEqual(session.getView().route, { status: "blocked", reason });
    assert.equal(session.getView().actionWait, undefined);
    assert.equal(run.callbacks.size, 0);
  }
});

test("subscription codec accepts earlier v1 with social commands and rejects malformed or unavailable IDs", async () => {
  const game = await load();
  const initial = createInitialStoryState(game);
  const denied = subscribeToSocialProfile(game, initial, "lantern", "mira_courtyard");
  assert.deepEqual(denied, { status: "rejected", reason: "SOCIAL_PROFILE_UNAVAILABLE", state: initial });
  const result = subscribeToSocialProfile(game, step(game, initial, "publish"), "courtyard", "mira_courtyard");
  assert.equal(result.status, "applied");
  const current = createCurrentSave(game, result.state, savedAt);
  const slot = createSlotSave(game, "slot-test", result.state, savedAt);
  for (const record of [current, slot]) {
    const legacy = structuredClone(record);
    delete legacy.story.social.subscribedProfileIds;
    const restored = parseSave(game, record.kind, JSON.stringify(legacy));
    assert.deepEqual(restored.story.social.publications, result.state.social.publications);
    assert.deepEqual(restored.story.social.subscribedProfileIds, []);
    assert.deepEqual(parseSave(game, record.kind, JSON.stringify(record)), record);
    for (const value of [null, {}, "mira_courtyard", [3], ["unknown"], ["night_lantern"], ["mira_courtyard", "mira_courtyard"]]) {
      const malformed = structuredClone(record);
      malformed.story.social.subscribedProfileIds = value;
      assert.throws(() => parseSave(game, record.kind, JSON.stringify(malformed)), { code: "INCOMPATIBLE_STORY" });
    }
  }
});

test("social demo drives the phone view, local attachments and restored collection", async () => {
  const root = new URL("../game-social-demo/", import.meta.url);
  const game = await loadValidatedGamePackage({ readText: (path) => readFile(new URL(path, root), "utf8") });
  const run = await socialSession(game, {
    find: (path) => ({ url: new URL(path, root).href, readBytes: () => readFile(new URL(path, root)) }),
  });
  const session = await run.open();
  const windows = { screen: "social", appId: "windows" };
  const velvet = { screen: "social", appId: "velvet" };
  const subscribe = (context, profile) =>
    session.subscribeToSocialProfile(subscription(session, context.appId, profile));
  const feed = (context) => session.getSocialView(context.appId).feed.map(({ postId }) => postId);

  assert.deepEqual(getSocialApps(game.social).map(({ id }) => id), ["windows", "velvet"]);
  assert.deepEqual(session.getGallery().map(({ status }) => status), Array(4).fill("locked"));
  assert.deepEqual(feed(windows), []);
  assert.deepEqual(session.getSocialView(velvet.appId).catalog, []);
  assert.equal(session.getSocialAttachment("windows", "coffee_post", "coffee"), undefined);
  await session.saveSlot("slot-1");

  session.activate(chat("nina"));
  run.tick(1800);
  const queued = [...run.callbacks.keys()][0];
  const paused = session.getStory();
  session.activate(windows);
  assert.equal(run.callbacks.size, 0);
  queued();
  assert.equal(subscribe(windows, "nina_windows"), true);
  assert.equal(subscribe(windows, "nina_windows"), false);
  assert.deepEqual(session.getStory().cursor, paused.cursor);
  assert.equal(session.getStory().messages.length, paused.messages.length);
  assert.deepEqual(feed(windows), ["coffee_post", "city_post"]);
  assert.deepEqual(session.getCollection().openedMediaIds, ["coffee", "city"]);
  assert.equal(session.getSocialAttachment("windows", "coffee_post", "coffee").mimeType, "image/png");
  assert.equal(session.getSocialAttachment("windows", "coffee_post", "city"), undefined);
  assert.equal(session.getSocialAttachment("velvet", "coffee_post", "coffee"), undefined);
  const stale = subscription(session, "windows", "ilya_windows");
  session.activate({ screen: "blocked" });
  assert.equal(session.subscribeToSocialProfile(stale), false);
  session.activate(chat("nina"));

  function playThrough(target) {
    for (let steps = 0; steps < 70; steps++) {
      const { cursor, status } = session.getStory();
      if (cursor.commandId === target || status === "story-completed") return;
      const { route, choice } = session.getView();
      if (route.status === "chat" && route.waitingForChat) session.activate(chat(route.chat.id));
      else if (choice) session.selectChoice(choice.cursor, choice.options[0].id);
      else if (run.callbacks.size) run.tick([...run.callbacks.values()][0]);
      else assert.equal(session.send(cursor), true);
    }
    assert.fail("Story route did not reach " + target);
  }

  playThrough("cups_online");
  assert.deepEqual(feed(windows), ["evening_post", "coffee_post", "city_post"]);
  assert.equal(session.getSocialView("windows").feed[0].publishedAtMinutes, 18 * 60 + 18);
  assert.deepEqual(session.getCollection().openedMediaIds, ["coffee", "city", "evening"]);

  playThrough("door");
  session.activate(velvet);
  assert.deepEqual(feed(velvet), []);
  assert.deepEqual(session.getSocialView("velvet").catalog.map(({ handle, subscribed }) => [handle, subscribed]),
    [["black_clove", false]]);
  assert.equal(session.getGalleryResource("glamour"), undefined);
  assert.equal(subscribe(velvet, "velvet_clove"), true);
  assert.equal(session.getSocialAttachment("velvet", "glamour_post", "glamour").nsfw, true);
  assert.deepEqual(feed(velvet), ["glamour_post"]);
  playThrough(null);
  assert.equal(session.getStory().status, "story-completed");
  await session.flush();

  const restored = await run.open();
  assert.deepEqual(restored.getStory(), session.getStory());
  assert.equal(restored.getGallery().filter(({ status }) => status === "opened").length, 4);
  await restored.loadSlot("slot-1");
  assert.deepEqual(restored.getSocialView("windows").feed, []);
  assert.equal(restored.getSocialAttachment("velvet", "glamour_post", "glamour"), undefined);
  assert.equal(restored.getGalleryResource("glamour").nsfw, true);
  await restored.startNewStory();
  assert.equal((await restored.inspectSlot("slot-1")).status, "saved");
  assert.equal(restored.getCollection().openedMediaIds.length, 4);
});

test("social post navigation returns to the current feed or profile and keeps networks separate", () => {
  const profile = openSocialTarget({ kind: "profile", appId: "a", profileId: "author" });
  const post = openSocialTarget({ kind: "post", appId: "a", postId: "one" }, profile);
  assert.deepEqual(post.destination, { page: "post", id: "one", back: profile.destination });
  assert.deepEqual(openSocialTarget({ kind: "post", appId: "a", postId: "two" }, post).destination.back, profile.destination);
  assert.deepEqual(openSocialTarget({ kind: "post", appId: "b", postId: "three" }, post).destination.back, { page: "feed" });
});

for (const early of [false, true]) {
  test(`Свет в окне reaches its finale with ${early ? "early" : "required"} actions`, async () => {
    const root = new URL("../game-social-actions/", import.meta.url);
    const game = await loadValidatedGamePackage({ readText: (path) => readFile(new URL(path, root), "utf8") });
    for (const { path } of game.media) {
      assert.deepEqual(await readFile(new URL(path, root)), await readFile(new URL("../game-social-demo/" + path, import.meta.url)));
    }
    const run = await socialSession(game, {
      find: (path) => ({ url: new URL(path, root).href, readBytes: () => readFile(new URL(path, root)) }),
    });
    let session = await run.open();
    const vera = chat("vera");
    const streets = { screen: "social", appId: "streets" };
    const lamplight = { screen: "social", appId: "lamplight" };

    function reach(target) {
      for (let steps = 0; steps < 70; steps++) {
        const { cursor, status } = session.getStory();
        if (cursor.commandId === target || status === "story-completed") return;
        const { route, choice } = session.getView();
        if (route.status === "chat" && route.waitingForChat) session.activate(chat(route.chat.id));
        else if (choice) assert.equal(session.selectChoice(choice.cursor, choice.options[0].id), true);
        else if (run.callbacks.size) run.tick([...run.callbacks.values()][0]);
        else assert.fail("Story stopped at " + cursor.commandId);
      }
      assert.fail("Story did not reach " + target);
    }

    if (!early) {
      session.activate(vera);
      reach("subscribe_wait");
      const wait = session.getView().actionWait;
      assert.equal(wait.status, "required");
      assert.deepEqual(session.getActionWaitDestination(wait), { kind: "profile", appId: "streets", profileId: "vera_streets" });
      assert.equal(session.accelerate(wait.cursor), false);
      assert.equal(run.callbacks.size, 0);
    }
    session.activate(streets);
    assert.equal(session.subscribeToSocialProfile(subscription(session, "streets", "vera_streets")), true);
    assert.deepEqual(session.getCollection().openedMediaIds, ["coffee", "city"]);
    assert.equal(session.getView().socialNotification, undefined);
    assert.equal(run.callbacks.size, 0);

    reach("feeling");
    const first = session.getView().socialNotification;
    assert.equal(first.postId, "note_post");
    assert.equal(session.dismissSocialNotification(first.key), true);
    reach("cups");
    const second = session.getView().socialNotification;
    assert.equal(second.postId, "evening_post");
    assert.equal(session.dismissSocialNotification(first.key), false);
    assert.deepEqual(session.activateSocialNotification(second.key), { appId: "streets", postId: "evening_post" });
    assert.deepEqual(session.getStory().social.viewedPostIds, []);
    session.activate(streets);
    assert.equal(session.confirmSocialPostView(postView(session, "evening_post", "streets")), true);
    assert.equal(run.callbacks.size, 0);
    reach("checkpoint");
    await session.saveSlot("slot-1");

    if (!early) {
      reach("view_wait");
      await session.flush();
      session = await run.open();
      session.activate(vera);
      const wait = session.getView().actionWait;
      assert.equal(wait.status, "required");
      assert.deepEqual(session.getActionWaitDestination(wait), { kind: "profile", appId: "lamplight", profileId: "vera_lamplight" });
    }
    session.activate(lamplight);
    assert.equal(session.getSocialPost("lamplight", "portrait_post"), undefined);
    assert.equal(session.subscribeToSocialProfile(subscription(session, "lamplight", "vera_lamplight")), true);
    assert.equal(session.getGalleryResource("glamour").nsfw, true);
    assert.deepEqual(session.getStory().social.viewedPostIds, ["evening_post"]);
    const paused = session.getStory();
    assert.equal(session.confirmSocialPostView(postView(session, "portrait_post", "lamplight")), true);
    assert.equal(session.confirmSocialPostView(postView(session, "portrait_post", "lamplight")), false);
    assert.deepEqual(session.getStory().cursor, paused.cursor);
    assert.equal(session.getStory().storyMinutes, paused.storyMinutes);
    assert.equal(run.callbacks.size, 0);
    await session.flush();
    session = await run.open();
    assert.equal(session.getView().socialNotification, undefined);

    reach("finish");
    assert.deepEqual(session.getStory().social.viewedPostIds, ["evening_post", "portrait_post"]);
    reach("complete");
    assert.equal(session.getStory().status, "story-completed");
    await session.loadSlot("slot-1");
    assert.deepEqual(session.getStory().social.viewedPostIds, ["evening_post"]);
    assert.ok(session.getGalleryResource("glamour"));
    reach("view_wait");
    assert.equal(session.getView().actionWait.status, "required");
    await session.startNewStory();
    assert.equal(session.getView().socialNotification, undefined);
    assert.equal(session.getSocialView("lamplight").catalog.length, 0);
    assert.equal(session.getCollection().openedMediaIds.length, 4);
  });
}

test("На полях restores two independent local stories and replays a different branch from a slot", async () => {
  const root = new URL("../game-social-comments/", import.meta.url);
  const game = await loadValidatedGamePackage({ readText: (path) => readFile(new URL(path, root), "utf8") });
  assert.equal(game.chapters.length, 2);
  assert.equal(game.media.length, 4);
  for (const { path, collectible } of game.media) {
    assert.equal(collectible, true);
    assert.deepEqual(await readFile(new URL(path, root)),
      await readFile(new URL("../game-social-actions/" + path, import.meta.url)));
  }
  const run = await socialSession(game, {
    find: (path) => ({ url: new URL(path, root).href, readBytes: () => readFile(new URL(path, root)) }),
  });
  let session = await run.open();
  const margins = { screen: "social", appId: "margins" };
  const amber = { screen: "social", appId: "amber" };
  const token = () => session.getView().socialContextToken;
  const subscribe = ({ appId }, profileId) => session.subscribeToSocialProfile({ appId, profileId, contextToken: token() });
  const post = ({ appId }, postId) => session.getSocialPost(appId, postId);
  const action = ({ appId }, postId) => ({ appId, postId, contextToken: token() });
  const open = (screen, postId) => {
    const target = openSocialTarget({ kind: "post", appId: screen.appId, postId }, screen);
    assert.deepEqual(target.destination.back, { page: "feed" });
    assert.ok(post(screen, target.destination.id));
    assert.equal(session.activate({ ...screen, postId: target.destination.id }), true);
  };
  const start = (screen, postId, optionId) =>
    session.submitSocialComment({ ...action(screen, postId), optionId });
  const next = (screen, postId, nodeId, optionId) =>
    session.continueSocialCommentStory({ ...action(screen, postId), nodeId, optionId });
  const visible = (screen, postId) => post(screen, postId).comments.map(({ text }) => text);
  const applied = { status: "applied" };

  function reach(target) {
    assert.equal(session.activate(chat("sonya")), true);
    for (let steps = 0; steps < 70; steps++) {
      const current = session.getStory();
      if (current.cursor.commandId === target || current.status === "story-completed") return;
      const { choice } = session.getView();
      if (choice) assert.equal(session.selectChoice(choice.cursor, choice.options[0].id), true);
      else {
        const [delay] = run.callbacks.values();
        assert.notEqual(delay, undefined, current.cursor.commandId);
        run.tick(delay);
      }
    }
    assert.fail("Story route did not reach " + target);
  }

  session.activate(margins);
  assert.equal(subscribe(margins, "sonya_margins"), true);
  const likeInFeed = { ...action(margins, "city_post"), liked: true };
  assert.equal(session.setSocialPostLiked(likeInFeed), true);
  assert.deepEqual(session.getStory().social.viewedPostIds, []);
  open(margins, "city_post");
  assert.equal(session.setSocialPostLiked(likeInFeed), false);
  assert.equal(post(margins, "city_post").liked, true);
  assert.equal(session.setSocialPostLiked({ ...action(margins, "city_post"), liked: false }), true);
  assert.deepEqual(post(margins, "city_post").commentOptions, []);
  assert.equal(visible(margins, "city_post").length, 1);
  assert.doesNotMatch(JSON.stringify(post(margins, "city_post")), /Лида|lida|Ветрова/);
  open(margins, "coffee_post");
  assert.deepEqual(start(margins, "coffee_post", "save_cup"), applied);
  assert.equal(start(margins, "coffee_post", "save_cup").status, "rejected");
  assert.equal(visible(margins, "coffee_post").length, 1);
  assert.deepEqual(post(margins, "coffee_post").commentOptions, []);

  reach("new_post");
  const notification = session.getView().socialNotification;
  assert.equal(notification.postId, "evening_post");
  assert.deepEqual(session.activateSocialNotification(notification.key), { appId: "margins", postId: "evening_post" });
  const before = session.getStory();
  open(margins, "evening_post");
  assert.equal(run.callbacks.size, 0);
  assert.equal(session.setSocialPostLiked({ ...action(margins, "evening_post"), liked: true }), true);
  assert.deepEqual(start(margins, "evening_post", "ask"), applied);
  const stale = { ...action(margins, "evening_post"), nodeId: "question", optionId: "joke" };
  for (const field of ["cursor", "messages", "variables", "storyMinutes"]) {
    assert.deepEqual(session.getStory()[field], before[field]);
  }
  reach("reaction_portrait");
  assert.equal(visible(margins, "city_post").length, 2);
  session.activate(amber);
  assert.equal(subscribe(amber, "sonya_amber"), true);
  open(amber, "portrait_post");
  assert.deepEqual(start(amber, "portrait_post", "color"), applied);
  open(margins, "evening_post");
  assert.equal(session.continueSocialCommentStory(stale).reason, "INVALID_SOCIAL_CONTEXT");
  assert.deepEqual(post(margins, "evening_post").commentOptions.map(({ id }) => id), ["joke", "honest"]);
  assert.deepEqual(post(amber, "portrait_post").commentOptions.map(({ id }) => id), ["keep"]);
  session.activate({ screen: "settings" });
  await session.saveSlot("slot-1");

  reach("view_portrait");
  session.activate(amber);
  assert.equal(session.setSocialPostLiked({ ...action(amber, "portrait_post"), liked: true }), true);
  assert.equal(session.getStory().social.viewedPostIds.includes("portrait_post"), false);
  open(amber, "portrait_post");
  assert.equal(session.confirmSocialPostView(action(amber, "portrait_post")), true);
  reach(null);
  assert.equal(session.getStory().status, "story-completed");
  open(margins, "evening_post");
  assert.deepEqual(next(margins, "evening_post", "question", "joke"), applied);
  assert.deepEqual(next(margins, "evening_post", "playful", "together"), applied);
  const pathA = visible(margins, "evening_post");
  assert.match(pathA.join(" "), /выставить счёт/);
  await session.flush();
  const done = session.getStory();
  session = await run.open();
  assert.equal(session.getView().context.screen, "home");
  assert.deepEqual(session.getStory(), done);
  assert.deepEqual(visible(margins, "evening_post"), pathA);
  assert.equal(post(margins, "evening_post").liked, true);
  assert.equal(visible(margins, "coffee_post").length, 1);
  assert.deepEqual(post(amber, "portrait_post").commentOptions.map(({ id }) => id), ["keep"]);
  open(amber, "portrait_post");
  assert.deepEqual(next(amber, "portrait_post", "color_choice", "keep"), applied);
  assert.deepEqual(post(amber, "portrait_post").commentOptions, []);
  session.activate({ screen: "settings" });
  await session.saveSlot("slot-2");
  await session.loadSlot("slot-1");
  open(margins, "evening_post");
  assert.deepEqual(next(margins, "evening_post", "question", "honest"), applied);
  assert.deepEqual(next(margins, "evening_post", "sincere", "together"), applied);
  const pathB = visible(margins, "evening_post");
  assert.match(pathB.join(" "), /Спасибо, что сказал/);
  assert.doesNotMatch(pathB.join(" "), /выставить счёт/);
  assert.equal(pathB.at(-1), pathA.at(-1));
  assert.deepEqual(post(margins, "evening_post").commentOptions, []);

  await session.startNewStory();
  assert.deepEqual(session.getStory().social.likedPostIds, []);
  assert.deepEqual(session.getStory().social.submittedComments, []);
  assert.deepEqual(session.getStory().social.commentStories, []);
  assert.equal(session.getCollection().openedMediaIds.length, 4);
  for (const id of ["slot-1", "slot-2"]) assert.equal((await session.inspectSlot(id)).status, "saved");
});

function loadImpact(condition, edit = () => {}) {
  return load(({ game, impact, social }) => {
    game.chapters[0].episodes[0].file = "impact.json";
    // Bootstrap variant with the branch as the very first command.
    impact.commands = [impact.commands.at(-1)];
    const [branch] = impact.commands;
    if (condition) branch.condition = condition;
    edit(branch, impact, social);
  });
}

const notice = { app_id: "lantern", post_id: "notice" };
const entry = { type: "local_comment_selected", ...notice, option_id: "see_you" };
const completed = { type: "local_story_completed", ...notice };

test("local branch references are scoped to a network, post and optional node independent of availability", async () => {
  await loadImpact();
  await loadImpact({ ...entry, app_id: "courtyard", post_id: "hello", option_id: "greeting" });
  await loadImpact({ ...entry, node_id: "park_route", option_id: "park" });
  await loadImpact({ ...entry, node_id: "bridge_route", option_id: "agree" });
  await loadImpact(entry, (_, __, social) => { social.posts[1].initially_published = false; });
  await loadImpact(completed);
});

test("local branch rejects invalid scoped references and transfers at exact fields", async () => {
  for (const [condition, code, path, edit] of [
    [{ ...entry, app_id: "missing" }, "UNKNOWN_SOCIAL_APP", "condition/app_id"],
    [{ ...entry, app_id: "courtyard" }, "SOCIAL_APP_MISMATCH", "condition/post_id"],
    [{ ...completed, post_id: "missing" }, "UNKNOWN_SOCIAL_POST", "condition/post_id"],
    [{ ...completed, post_id: "plans" }, "COMMENT_STORY_REQUIRED", "condition/post_id"],
    [{ ...entry, post_id: "plans" }, "UNKNOWN_COMMENT_OPTION", "condition/option_id"],
    [{ ...entry, option_id: "park" }, "UNKNOWN_COMMENT_OPTION", "condition/option_id"],
    [{ ...entry, node_id: "missing" }, "UNKNOWN_COMMENT_STORY_NODE", "condition/node_id"],
    [{ ...entry, node_id: "meeting" }, "UNKNOWN_COMMENT_OPTION", "condition/option_id"],
    [{ ...entry, node_id: "park_route", option_id: "agree" }, "UNKNOWN_COMMENT_OPTION", "condition/option_id"],
    [completed, "INVALID_EPISODE_TARGET", "then_episode_id", b => { b.then_episode_id = "social"; }],
    [entry, "UNKNOWN_EPISODE", "else_episode_id", b => { b.else_episode_id = "missing"; }],
    [entry, "MISPLACED_STORY_TRANSFER", "type", (_, e) => e.commands.push({ id: "end", type: "end_story" })],
  ]) {
    await assert.rejects(loadImpact(condition, edit), error => {
      assert.deepEqual(error.errors.map(e => [e.file, e.fieldPath, e.code]), [["impact.json", "/commands/0/" + path, code]]);
      return true;
    });
  }
});

test("local conditions have closed shapes and require both targets", async () => {
  for (const [condition, field, edit] of [
    [{ ...entry, type: "expression" }, "condition/type"],
    [{ ...entry, node_id: null }, "condition/node_id"],
    [{ ...entry, option_id: undefined }, "condition/option_id"],
    [{ ...entry, op: "eq" }, "condition/op"],
    [{ ...completed, value: true }, "condition/value"],
    [{ ...completed, variable_id: "share_walk" }, "condition/variable_id"],
    [{ ...completed, node_id: "meeting" }, "condition/node_id"],
    [{ ...completed, option_id: "park" }, "condition/option_id"],
    [entry, "then_episode_id", b => { delete b.then_episode_id; }],
    [completed, "else_episode_id", b => { delete b.else_episode_id; }],
  ]) {
    await assert.rejects(loadImpact(condition, edit), {
      code: "INVALID_STRUCTURE", file: "impact.json", fieldPath: "/commands/0/" + field,
    });
  }
});

test("bootstrap takes else once without waiting for a comment or sending the target command", async () => {
  for (const condition of [undefined, entry, completed]) {
    const game = await loadImpact(condition, (_, __, social) => { social.posts[1].initially_published = false; });
    const run = await socialSession(game);
    const session = await run.open();
    const before = session.getStory();
    session.activate(messenger);
    const [stale] = run.callbacks.keys();
    session.activate(lantern);
    stale();
    assert.equal(run.callbacks.size, 0);
    assert.equal(session.getStory(), before);
    session.activate(messenger);
    const [tick] = run.callbacks.keys();
    run.tick();
    tick();
    stale();
    assert.deepEqual(session.getStory(), { ...before, visitedEpisodeIds: ["social", "quiet"],
      cursor: { episodeId: "quiet", commandId: "finish_quiet" } });
    assert.equal(run.callbacks.size, 1);
    assert.equal(session.getView().socialNotification, undefined);
    assert.equal(session.getRejection(), undefined);
    await session.flush();
    assert.deepEqual((await run.open()).getStory(), session.getStory());
  }
});

// A skipped local branch enables tracking while the original variable branch remains executable.
function trackedGame(edit = () => {}) {
  return load(files => {
    files.impact.id = "skipped";
    files.game.chapters[0].episodes.splice(1, 0, { id: "skipped", file: "impact.json" });
    edit(files);
  });
}

function appliedState(result) {
  assert.equal(result.status, "applied", result.reason);
  return result.state;
}

const parkChoice = node_id => ({ ...entry, node_id, option_id: "park" });
const helloChoice = { ...entry, app_id: "courtyard", post_id: "hello", option_id: "greeting" };

test("facts include actions exactly at the branch boundary", async () => {
  const game = await loadImpact(entry, (_, __, social) => { social.profiles[1].initially_available = true; });
  let state = createInitialStoryState(game);
  const at = storyBoundary(state);
  state = appliedState(subscribeToSocialProfile(game, state, "lantern", "lantern_editor"));
  state = appliedState(submitSocialComment(game, state, "lantern", "notice", "see_you"));
  assert.equal(hasLocalFactAt(game, state, entry, at), true);
  assert.equal(hasLocalFactAt(game, state, completed, at), false);
  state = appliedState(continueSocialCommentStory(game, state, "lantern", "notice", "meeting", "later"));
  assert.equal(hasLocalFactAt(game, state, completed, at), true);
  const next = appliedState(stepStory(game, state, state.cursor));
  assert.deepEqual(next, { ...state, visitedEpisodeIds: ["social", "with_publication"],
    cursor: { episodeId: "with_publication", commandId: "publish_walk" } });
  assert.equal(stepStory(game, next, state.cursor).reason, "STALE_CURSOR");
});

test("positions distinguish empty episode pauses and linear completion with identical clocks", async () => {
  const game = await trackedGame(({ episode, quiet }) => {
    episode.commands = [{ id: "jump", type: "goto_episode", target_episode_id: "quiet" }];
    quiet.commands = [];
  });
  let state = createInitialStoryState(game);
  const start = storyBoundary(state);
  state = appliedState(subscribeToSocialProfile(game, state, "courtyard", "mira_courtyard"));
  state = appliedState(stepStory(game, state, state.cursor));
  const pause = storyBoundary(state);
  state = appliedState(submitSocialComment(game, state, "courtyard", "park_view", "ask_route"));
  state = appliedState(advanceEpisode(game, state, "quiet"));
  state = appliedState(continueSocialCommentStory(game, state, "courtyard", "park_view", "route", "thanks"));
  const finish = storyBoundary(state);
  const parkEntry = { ...helloChoice, post_id: "park_view", option_id: "ask_route" };
  const parkDone = { ...completed, app_id: "courtyard", post_id: "park_view" };
  assert.deepEqual([start, pause, finish].map(at => hasLocalFactAt(game, state, parkEntry, at)), [false, true, true]);
  assert.deepEqual([start, pause, finish].map(at => hasLocalFactAt(game, state, parkDone, at)), [false, false, true]);
  assert.deepEqual(createCurrentSave(game, state, savedAt).story, state);
});

test("comment chronology validates actual route, publication, reply authors and per-post order in both codecs", async () => {
  const game = await trackedGame(({ social }) => {
    social.posts[1].comment_story.nodes[0].replies.pop();
    social.posts[1].comment_story.nodes[1].replies[0].profile_id = "night_lantern";
  });
  let state = createInitialStoryState(game);
  const start = storyBoundary(state);
  state = appliedState(subscribeToSocialProfile(game, state, "lantern", "lantern_editor"));
  state = appliedState(submitSocialComment(game, state, "lantern", "notice", "see_you"));
  const step = () => { state = appliedState(stepStory(game, state, state.cursor)); };
  for (let i = 0; i < 6; i++) step();
  state = appliedState(selectChoice(game, state, state.cursor, "share"));
  const branch = storyBoundary(state);
  state = appliedState(continueSocialCommentStory(game, state, "lantern", "notice", "meeting", "park"));
  step();
  const after = storyBoundary(state);
  state = appliedState(continueSocialCommentStory(game, state, "lantern", "notice", "park_route", "park"));
  state = appliedState(subscribeToSocialProfile(game, state, "lantern", "night_lantern"));
  step();
  state = appliedState(submitSocialComment(game, state, "lantern", "walk", "greeting"));
  state = appliedState(subscribeToSocialProfile(game, state, "courtyard", "mira_courtyard"));
  state = appliedState(submitSocialComment(game, state, "courtyard", "hello", "greeting"));
  const now = storyBoundary(state);
  const before = structuredClone(state);
  const fact = (target, at) => hasLocalFactAt(game, state, target, at);
  assert.equal(fact(entry, start), true);
  assert.equal(fact(parkChoice("meeting"), branch), true);
  assert.equal(fact(parkChoice("park_route"), branch), false);
  assert.equal(fact(parkChoice("park_route"), after), true);
  assert.equal(fact(completed, branch), false);
  assert.equal(fact(completed, after), true);
  assert.equal(fact(helloChoice, branch), false);
  assert.equal(fact(helloChoice, now), true);
  assert.equal(fact({ ...helloChoice, app_id: "lantern" }, now), false);
  assert.equal(fact({ ...completed, app_id: "courtyard", post_id: "hello" }, now), false);
  assert.equal(fact(entry, { ...now, commandId: "finish_shared" }), false);
  assert.deepEqual(state, before);
  for (const save of [createCurrentSave(game, state, savedAt), createSlotSave(game, "slot-x", state, savedAt)]) {
    const read = record => parseSave(game, save.kind, JSON.stringify(record)).story;
    assert.deepEqual(read(save), state);
    for (const change of [
      rows => rows.pop(),
      rows => rows.push(rows[0]),
      rows => { rows[0].postId = "unknown"; },
      rows => rows[0].positions.pop(),
      rows => rows[0].positions.push(now),
      rows => { rows[0].positions[1] = { ...start, commandId: "unlock" }; },
      rows => { rows[0].positions[2] = branch; rows[0].positions[1] = after; },
      rows => { rows[1].positions[0] = after; },
      rows => { rows[2].positions[0] = { ...branch, episodeId: "skipped" }; },
      rows => { rows[2].positions[0] = { ...branch, commandId: "missing" }; },
      rows => { rows[2].positions[0] = { ...now, commandId: "finish_shared" }; },
      rows => { rows[2].positions[0] = { ...branch, status: "episode-completed", commandId: null }; },
      rows => { rows[0].positions[0].unexpected = true; },
      rows => { rows[0].positions[1].upperBound = true; },
      rows => { rows[0].positions[0].upperBound = true; rows[1].positions[0].upperBound = true; },
    ]) {
      const bad = structuredClone(save);
      change(bad.story.social.commentPositions);
      assert.throws(() => read(bad), { code: "INCOMPATIBLE_STORY" });
    }
    const legacy = structuredClone(save);
    delete legacy.story.social.commentPositions;
    const restored = read(legacy);
    assert.deepEqual(restored.social.commentPositions[0].positions[0], { ...now, upperBound: true });
    assert.equal(hasLocalFactAt(game, restored, entry, branch), false);
    assert.equal(hasLocalFactAt(game, restored, completed, now), true);
  }
});

test("stamped autosaves remain atomic across failure, restart, legacy restore and alternate slot routes", async () => {
  const game = await trackedGame();
  const run = await socialSession(game);
  let session = await run.open();
  const screen = { ...lantern, postId: "notice" };
  const action = (nodeId, optionId) => ({ ...postView(session, "notice"), nodeId, optionId });
  const choose = (nodeId, optionId) => session.continueSocialCommentStory(action(nodeId, optionId));
  const marks = () => session.getStory().social.commentPositions[0].positions;
  session.setSettings({ ...session.getSettings(), autoReplies: false, speed: 2 });
  session.activate(courtyard);
  session.subscribeToSocialProfile(subscription(session));
  session.activate(lantern);
  session.subscribeToSocialProfile(subscription(session, "lantern", "lantern_editor"));
  reachSocialBranch(session, run);
  session.activate(screen);
  await session.saveSlot("slot-before");
  const at = storyBoundary(session.getStory());
  assert.equal(session.submitSocialComment(action(undefined, "see_you")).status, "applied");
  await session.saveSlot("slot-entry");
  const stale = action("meeting", "park");
  assert.equal(session.continueSocialCommentStory(stale).status, "applied");
  assert.equal(session.continueSocialCommentStory(stale).reason, "STALE_COMMENT_STORY_NODE");
  assert.deepEqual(marks(), [at, at]);
  assert.equal(run.callbacks.size, 0);
  session.activate(chat("park_chat"));
  for (let i = 0; i < 4; i++) run.tick();
  const end = storyBoundary(session.getStory());
  assert.equal(end.status, "story-completed");
  await session.flush();
  const persisted = run.files.get("current");
  session = await run.open();
  session.activate(screen);
  run.failNextCurrent();
  assert.equal(choose("park_route", "park").status, "applied");
  await assert.rejects(session.flush(), /current write failed/);
  assert.equal(run.files.get("current"), persisted);
  await session.retryAutosave();
  session = await run.open();
  assert.deepEqual(marks(), [at, at, end]);
  assert.equal(hasLocalFactAt(game, session.getStory(), completed, at), false);
  assert.equal(hasLocalFactAt(game, session.getStory(), completed, end), true);
  await session.loadSlot("slot-entry");
  session.activate(screen);
  assert.equal(session.continueSocialCommentStory(stale).reason, "INVALID_SOCIAL_CONTEXT");
  assert.deepEqual(marks(), [at]);
  assert.equal(choose("meeting", "bridge").status, "applied");
  assert.equal(choose("bridge_route", "agree").status, "applied");
  assert.equal(hasLocalFactAt(game, session.getStory(), completed, at), true);
  assert.equal(hasLocalFactAt(game, session.getStory(), parkChoice("meeting"), at), false);
  await session.flush();

  const old = JSON.parse(run.files.get("slot-entry"));
  delete old.story.social.commentPositions;
  old.kind = "current";
  delete old.slot_id;
  run.files.set("current", JSON.stringify(old));
  const writes = run.writes.length;
  session = await run.open();
  assert.equal(run.writes.length, writes);
  assert.equal(run.files.get("current"), JSON.stringify(old));
  session.activate(screen);
  assert.equal(choose("meeting", "later").status, "applied");
  await session.flush();
  assert.deepEqual(marks(), [{ ...at, upperBound: true }, at]);
  await session.loadSlot("slot-before");
  assert.deepEqual(session.getStory().social.commentPositions, []);
  await session.loadSlot("slot-entry");
  const media = session.getCollection();
  const settings = session.getSettings();
  const slot = run.files.get("slot-entry");
  await session.startNewStory();
  assert.deepEqual(session.getStory(), createInitialStoryState(game));
  assert.deepEqual(session.getCollection(), media);
  assert.deepEqual(session.getSettings(), settings);
  assert.equal(run.files.get("slot-entry"), slot);
});

test("live branch counts only the requested post, initial option, node choice or terminal path", async () => {
  const ordinary = { ...entry, option_id: "greeting" };
  for (const [condition, initial, choices, expected] of [
    [ordinary, "greeting", [], true],
    [ordinary, "see_you", [], false],
    [ordinary, "other_network", [], false],
    [entry, "greeting", [], false],
    [entry, "see_you", [], true],
    [parkChoice("meeting"), "see_you", [["meeting", "park"]], true],
    [parkChoice("park_route"), "see_you", [["meeting", "park"]], false],
    [parkChoice("park_route"), "see_you", [["meeting", "park"], ["park_route", "park"]], true],
    [completed, "greeting", [], false],
    [completed, "see_you", [], false],
    [completed, "see_you", [["meeting", "later"]], true],
    [completed, "see_you", [["meeting", "bridge"], ["bridge_route", "agree"]], true],
  ]) {
    const game = await loadImpact(condition, (_, __, social) => { social.profiles[1].initially_available = true; });
    let state = createInitialStoryState(game);
    if (initial === "other_network") {
      state = appliedState(subscribeToSocialProfile(game, state, "courtyard", "mira_courtyard"));
      state = appliedState(submitSocialComment(game, state, "courtyard", "hello", "greeting"));
    } else {
      state = appliedState(subscribeToSocialProfile(game, state, "lantern", "lantern_editor"));
      state = appliedState(submitSocialComment(game, state, "lantern", "notice", initial));
    }
    for (const [node, option] of choices) {
      state = appliedState(continueSocialCommentStory(game, state, "lantern", "notice", node, option));
    }
    const next = appliedState(stepStory(game, state, state.cursor));
    assert.equal(next.cursor.episodeId, expected ? "with_publication" : "quiet");
    assert.equal(isValidStoryState(game, next), true);
  }
});

function impactFork() {
  return load(files => {
    const { game, social, impact } = files;
    social.profiles[1].initially_available = true;
    game.chapters[0].episodes[0].file = "impact.json";
    const first = impact.commands.at(-1);
    first.condition = completed;
    first.then_episode_id = "thanks";
    first.else_episode_id = "question";
    const fork = ["thanks", "question"].map(id => {
      files[id] = { id, commands: [
        ...(id === "thanks" ? [{ id: "share", type: "update_variables",
          effects: [{ variable_id: "share_walk", op: "set", value: true }] }] : []),
        { id: "reply", type: "message", chat_id: "park_chat", sender_id: "mira", message_id: id,
          text: id === "thanks" ? "Спасибо, что договорились!" : "Как насчёт прогулки?" },
        { id: "join", type: "goto_episode", target_episode_id: "again" },
      ] };
      return { id, file: id + ".json" };
    });
    files.again = { id: "again", commands: [{ ...first, then_episode_id: "with_publication", else_episode_id: "quiet" }] };
    game.chapters[0].episodes.splice(1, 0, ...fork, { id: "again", file: "again.json" });
  });
}

test("replay evaluates each fork at its own boundary and preserves normalized legacy bounds", async () => {
  const game = await impactFork();
  let state = createInitialStoryState(game);
  const step = () => { state = appliedState(stepStory(game, state, state.cursor)); };
  step();
  const first = storyBoundary(state);
  state = appliedState(subscribeToSocialProfile(game, state, "lantern", "lantern_editor"));
  state = appliedState(submitSocialComment(game, state, "lantern", "notice", "see_you"));
  const early = state;
  step();
  assert.equal(state.cursor.episodeId, "question");
  step();
  step();
  const second = storyBoundary(state);
  state = appliedState(continueSocialCommentStory(game, state, "lantern", "notice", "meeting", "later"));
  step();
  assert.deepEqual(state.visitedEpisodeIds, ["social", "question", "again", "with_publication"]);
  assert.equal(state.storyMinutes, early.storyMinutes);
  assert.equal(state.variables.share_walk, false);
  assert.deepEqual(state.messages.map(m => m.message_id), ["impact_invite", "question"]);
  const late = state;

  for (const kind of ["current", "slot"]) {
    const save = story => kind === "current" ? createCurrentSave(game, story, savedAt)
      : createSlotSave(game, "slot-impact", story, savedAt);
    const read = record => parseSave(game, kind, JSON.stringify(record)).story;
    const unstamped = story => {
      const record = structuredClone(save(story));
      delete record.story.social.commentPositions;
      return record;
    };
    assert.deepEqual(read(save(late)), late);
    assert.throws(() => read(unstamped(late)), { code: "INCOMPATIBLE_STORY" });
    for (const edit of [
      s => { s.social.commentPositions[0].positions[1] = first; },
      s => { s.social.commentPositions[0].positions[1] = storyBoundary(late); },
      s => { s.social.commentPositions[0].positions[1] = { ...second, episodeId: "thanks", commandId: "reply" }; },
      s => { s.visitedEpisodeIds[3] = "quiet"; s.cursor = { episodeId: "quiet", commandId: "finish_quiet" }; },
      s => { s.variables.share_walk = true; },
      s => { s.messages[1].text = "Подмена"; },
      s => { s.social.commentPositions[0].positions = [0, 1].map(() => ({ ...second, upperBound: true })); },
    ]) {
      const bad = structuredClone(save(late));
      edit(bad.story);
      assert.throws(() => read(bad), { code: "INCOMPATIBLE_STORY" });
    }
    state = read(unstamped(early));
    const bound = { ...first, upperBound: true };
    assert.deepEqual(state.social.commentPositions[0].positions, [bound]);
    state = appliedState(continueSocialCommentStory(game, state, "lantern", "notice", "meeting", "later"));
    step();
    assert.equal(state.cursor.episodeId, "thanks");
    step();
    step();
    assert.equal(state.variables.share_walk, true);
    assert.equal(state.messages.at(-1).message_id, "thanks");
    assert.deepEqual(read(save(state)).social.commentPositions[0].positions, [bound, first]);
    assert.throws(() => read(unstamped(state)), { code: "INCOMPATIBLE_STORY" });
    state = createInitialStoryState(game);
    step();
    step();
    assert.deepEqual(read(unstamped(state)), state);
    const wrong = unstamped(state);
    wrong.story.visitedEpisodeIds[1] = "thanks";
    wrong.story.cursor = { episodeId: "thanks", commandId: "share" };
    assert.throws(() => read(wrong), { code: "INCOMPATIBLE_STORY" });
  }
});

test("returning to the story chat commits one branch, survives retry and keeps later comments local", async () => {
  const game = await impactFork();
  const run = await socialSession(game);
  let session = await run.open();
  const active = chat("park_chat");
  const post = { ...lantern, postId: "notice" };
  const submit = () => session.submitSocialComment({ ...postView(session, "notice"), optionId: "see_you" });
  const finish = () => session.continueSocialCommentStory({
    ...postView(session, "notice"), nodeId: "meeting", optionId: "later",
  });
  const route = () => session.getStory().visitedEpisodeIds;
  session.setSettings({ ...session.getSettings(), speed: 2, autoReplies: true });
  session.activate(courtyard);
  session.subscribeToSocialProfile(subscription(session));
  session.activate(lantern);
  session.subscribeToSocialProfile(subscription(session, "lantern", "lantern_editor"));
  session.activate(active);
  const [delivery] = run.callbacks.keys();
  assert.equal(session.accelerate(session.getStory().cursor), true);
  const [stale] = run.callbacks.keys();
  const before = session.getStory();
  await session.saveSlot("slot-early");
  await session.flush();
  const writes = run.writes.length;
  for (const context of [post, chat("other_chat"), { screen: "home" }, { screen: "gallery" },
    { screen: "settings" }, { screen: "blocked" }, messenger]) {
    assert.equal(session.activate(context), true);
    delivery();
    stale();
    assert.equal(run.callbacks.size, 0);
    assert.equal(session.getStory(), before);
  }
  await session.flush();
  assert.equal(run.writes.length, writes);
  session.activate(active);
  assert.equal(session.accelerate(before.cursor), false);
  const [branch] = run.callbacks.keys();
  run.failNextCurrent();
  run.tick();
  branch();
  assert.deepEqual(route(), ["social", "question"]);
  assert.equal(session.getStory().messages.length, 1);
  assert.equal(run.callbacks.size, 1);
  await assert.rejects(session.flush(), /current write failed/);
  assert.deepEqual(JSON.parse(run.files.get("current")).story, before);
  await session.retryAutosave();
  await session.saveSlot("slot-late");
  const [oldMessage] = run.callbacks.keys();
  session.activate(post);
  assert.equal(submit().status, "applied");
  const oldAction = { ...postView(session, "notice"), nodeId: "meeting", optionId: "later" };
  assert.equal(run.callbacks.size, 0);
  session.activate(active);
  oldMessage();
  assert.equal(session.accelerate(session.getStory().cursor), true);
  run.tick(); // join
  run.tick(); // incomplete at the second condition
  run.tick(); // end_story
  assert.deepEqual(route(), ["social", "question", "again", "quiet"]);
  session.activate(post);
  assert.equal(finish().status, "applied");
  assert.equal(session.getStory().status, "story-completed");
  assert.equal(run.callbacks.size, 0);
  await session.flush();
  const completedState = session.getStory();
  const writeCount = run.writes.length;
  session = await run.open();
  assert.deepEqual(session.getStory(), completedState);
  assert.equal(run.writes.length, writeCount);

  await session.loadSlot("slot-early");
  session.activate(active);
  const [cancelled] = run.callbacks.keys();
  session.activate(post);
  assert.equal(submit().status, "applied");
  assert.equal(session.continueSocialCommentStory(oldAction).reason, "INVALID_SOCIAL_CONTEXT");
  assert.equal(finish().status, "applied");
  cancelled();
  assert.equal(run.callbacks.size, 0);
  assert.deepEqual(route(), ["social"]);
  assert.equal(session.getStory().variables.share_walk, false);
  session.activate(active);
  run.tick();
  assert.deepEqual(route(), ["social", "thanks"]);
  assert.equal(session.getStory().variables.share_walk, false);
  run.tick();
  assert.equal(session.getStory().variables.share_walk, true);
  const [previousGeneration] = run.callbacks.keys();
  await session.loadSlot("slot-late");
  previousGeneration();
  assert.deepEqual(route(), ["social", "question"]);
  assert.deepEqual(session.getStory().social.commentPositions, []);
  const media = session.getCollection();
  const settings = session.getSettings();
  const slot = run.files.get("slot-late");
  await session.startNewStory();
  assert.deepEqual(session.getStory(), createInitialStoryState(game));
  assert.deepEqual(session.getSettings(), settings);
  assert.deepEqual(session.getCollection(), media);
  assert.equal(run.files.get("slot-late"), slot);
});

test("bad live local reference rejects once without a branch commit or retry loop", async () => {
  const game = await loadImpact(entry);
  const run = await socialSession(game);
  const session = await run.open();
  const before = session.getStory();
  game.chapters[0].episodes[0].commands[0].condition.option_id = "missing";
  session.activate(messenger);
  run.tick();
  assert.equal(session.getRejection(), "INVALID_LOCAL_STORY_CONDITION");
  assert.equal(run.callbacks.size, 0);
  assert.equal(session.getStory(), before);
  await session.flush();
  assert.equal(run.writes.length, 0);
});
