import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getContactView } from "../src/contact-view.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createCurrentSave, createProfileSave, createSlotSave, parseSave } from "../src/save-data.ts";
import { createInitialStoryState, isValidStoryState, stepStory } from "../src/story-execution.ts";
import { getAvailableSocialProfiles } from "../src/story-social.ts";

const assets = new URL("./fixtures/game-v1-media/", import.meta.url);
const find = path => ({ url: "/" + path, readBytes: () => readFile(new URL(path, assets)) });

async function load(edit = () => {}) {
  const files = {};
  for (const key of ["game", "characters", "chats", "media", "variables", "social", "contacts", "episode", "branch", "identity", "finish"]) {
    const folder = ["contacts", "episode", "branch", "identity", "finish"].includes(key) ? "contacts" : "social";
    files[key] = JSON.parse(await readFile(new URL(`./fixtures/game-v1-${folder}/${key}.json`, import.meta.url)));
  }
  files.game.files.contacts = "contacts.json";
  files.game.chapters[0].episodes.length = 1;
  files.characters.push({ id: "lev", display_name: "Лев" });
  files.chats[1].member_ids = ["player", "lev"];
  files.social.profiles[1].initially_available = true;
  edit(files);
  return loadValidatedGamePackage({
    async readText(path) {
      return JSON.stringify(files[path.replace(/\.json$/, "")]);
    },
  });
}

test("contacts are optional, ordered and independent of public profiles", async () => {
  const game = await load();
  assert.deepEqual(game.contacts.map(c => c.initially_available), [true, false]);
  assert.deepEqual(game.contacts[0].links.map(l => l.initially_revealed), [true, true, false]);
  const state = createInitialStoryState(game);
  for (const app of game.social.apps) {
    const profiles = getAvailableSocialProfiles(game.social, state.social, app.id);
    assert.ok(profiles.some(p => p.id === (app.id === "courtyard" ? "mira_courtyard" : "night_lantern")));
    for (const profile of profiles) {
      assert.equal("character_id" in profile || "links" in profile, false);
    }
  }
  const empty = await load(f => { f.contacts = []; f.episode.commands = []; });
  assert.deepEqual(empty.contacts, []);
  const absent = await load(f => { delete f.game.files.contacts; f.episode.commands = []; });
  assert.equal(absent.contacts, undefined);
  await load(f => {
    delete f.contacts[1].links;
    delete f.social.profiles[1].character_id;
    f.social.profiles[1].initially_available = false;
    f.contacts[0].initially_available = false;
  });
});

test("contact avatars use the local image checks without creating collection resources", async () => {
  const game = await load(f => { delete f.social.profiles[0].avatar_path; });
  const media = await prepareGameMedia(game, { find });
  assert.throws(() => media.resolve("neighbor"), { code: "UNKNOWN_MEDIA" });
  for (const [code, asset] of [["MEDIA_UNREADABLE", undefined], ["INVALID_MEDIA_CONTENT", find("media/park.png")]]) {
    await assert.rejects(prepareGameMedia(game, { find: path => path === "media/clouds.jpeg" ? asset : find(path) }),
      { code, file: "contacts.json", fieldPath: "/0/avatar_path" });
  }
});

test("contacts validate strict objects, scoped IDs, targets, ownership and paths", async () => {
  for (const [code, edit] of [
    ["INVALID_STRUCTURE", f => f.contacts[0].phone = "123"],
    ["INVALID_STRUCTURE", f => f.contacts[0].description = " "],
    ["INVALID_STRUCTURE", f => f.contacts[0].id = "A"],
    ["INVALID_STRUCTURE", f => delete f.contacts[0].initially_available],
    ["INVALID_STRUCTURE", f => delete f.contacts[0].links[1].initially_revealed],
    ["INVALID_STRUCTURE", f => f.contacts[0].links[0].type = "url"],
    ["INVALID_STRUCTURE", f => f.contacts[0].links[0].profile_id = "other"],
    ["INVALID_STRUCTURE", f => f.contacts[0].links[1].url = "external"],
    ["INVALID_STRUCTURE", f => f.episode.commands[0].link_id = "talk"],
    ["INVALID_STRUCTURE", f => delete f.episode.commands[1].link_id],
    ["INVALID_STRUCTURE", f => f.episode.commands[1].type = "create_contact"],
    ["INVALID_PATH", f => f.game.files.contacts = "../contacts.json"],
    ["INVALID_PATH", f => f.contacts[0].avatar_path = "https://example.org/a.png"],
    ["INVALID_PATH", f => f.contacts[0].avatar_path = "../a.png"],
    ["INVALID_MEDIA_EXTENSION", f => f.contacts[0].avatar_path = "a.gif"],
    ["CONTACT_AVATAR_IS_STORY_MEDIA", f => f.contacts[0].avatar_path = "media/park.png"],
    ["DUPLICATE_ID", f => f.contacts[1].id = "neighbor"],
    ["DUPLICATE_ID", f => f.contacts[1].character_id = "mira"],
    ["DUPLICATE_ID", f => f.contacts[0].links[1].id = "talk"],
    ["DUPLICATE_ID", f => f.contacts[0].links.push({ ...f.contacts[0].links[0], id: "again" })],
    ["DUPLICATE_ID", f => f.contacts[0].links.push({ ...f.contacts[0].links[1], id: "again" })],
    ["DUPLICATE_ID", f => f.episode.commands[1].id = "meet"],
    ["UNKNOWN_CHARACTER", f => f.contacts[0].character_id = "missing"],
    ["UNKNOWN_CHAT", f => f.contacts[0].links[0].chat_id = "missing"],
    ["UNKNOWN_SOCIAL_APP", f => delete f.game.files.social],
    ["UNKNOWN_SOCIAL_APP", f => f.contacts[0].links[1].app_id = "missing"],
    ["UNKNOWN_SOCIAL_PROFILE", f => f.contacts[0].links[1].profile_id = "missing"],
    ["SOCIAL_APP_MISMATCH", f => f.contacts[0].links[1].app_id = "lantern"],
    ["CONTACT_CHARACTER_MISMATCH", f => f.contacts[0].links[0].chat_id = "other_chat"],
    ["CONTACT_CHARACTER_MISMATCH", f => f.social.profiles[1].character_id = "lev"],
    ["UNKNOWN_CONTACT", f => delete f.game.files.contacts],
    ["UNKNOWN_CONTACT", f => f.episode.commands[0].contact_id = "missing"],
    ["UNKNOWN_CONTACT_LINK", f => f.episode.commands[1].contact_id = "guide"],
  ]) {
    await assert.rejects(load(edit), error => error.code === code || !!error.errors?.some(e => e.code === code), String(edit));
  }
});

const savedAt = "2026-12-29T10:00:00Z";
const messenger = { screen: "messenger" };
const park = { screen: "chat", chatId: "park_chat" };
const contacts = { screen: "contacts" };
const alias = { contactId: "neighbor", linkId: "alias" };

function step(game, state) {
  const result = stepStory(game, state, state.cursor);
  assert.equal(result.status, "applied", result.reason);
  return result.state;
}

test("contacts project only known links, independently of profile subscriptions", async () => {
  for (const configured of [false, true]) {
    const game = await load(f => {
      if (!configured) delete f.game.files.contacts;
      f.contacts = [];
      f.episode.commands = [];
    });
    const state = createInitialStoryState(game);
    const playback = createPhonePlayback(game, {
      media: await prepareGameMedia(game, { find }), readStory: () => state,
      now: () => 0, schedule: assert.fail, commitStory: assert.fail,
    });
    assert.equal(playback.update(contacts, 1, false), configured);
    assert.deepEqual(playback.getContactView(), { configured, contacts: [] });
    const old = createCurrentSave(game, state, savedAt);
    delete old.story.contacts;
    assert.deepEqual(parseSave(game, "current", JSON.stringify(old)).story, state);
  }
  const game = await load(f => {
    f.contacts[1].avatar_path = "media/clouds.jpeg";
    f.contacts.reverse();
  });
  const media = await prepareGameMedia(game, { find });
  const start = createInitialStoryState(game);
  assert.equal(media.resolveContactAvatars(start).get("guide"), undefined);
  const view = getContactView(game, start, media);
  assert.deepEqual(view.contacts, [{
    id: "neighbor", displayName: "Мира", description: "Соседка, ведёт фотокружок.",
    avatar: { url: "/media/clouds.jpeg", mimeType: "image/jpeg" },
    links: [
      { id: "talk", title: "Мира", destination: { type: "chat", chatId: "park_chat" } },
      { id: "public", title: "Мира", destination: { type: "social_profile", appId: "courtyard", profileId: "mira_courtyard" } },
    ],
  }]);
  assert.throws(() => view.contacts[0].links.pop(), TypeError);
  const met = step(game, start);
  assert.deepEqual(getContactView(game, met).contacts.map(c => c.id), ["guide", "neighbor"]);
  assert.equal(media.resolveContactAvatars(met).get("guide").mimeType, "image/jpeg");
  const known = step(game, met);
  assert.equal(getContactView(game, known).contacts[1].links.at(-1).title, "Сова");
  assert.deepEqual(known.social, start.social);
  assert.deepEqual(known.social.subscribedProfileIds, []);
});

test("reveal before contact and targets, repeated commands and stale requests", async () => {
  const game = await load(f => {
    f.game.initial_chat_ids = [];
    f.social.profiles[1].initially_available = false;
    f.contacts[0].initially_available = false;
    const reveal = f.episode.commands[1];
    const open = { id: "open", type: "unlock_contact", contact_id: "neighbor" };
    f.episode.commands = [
      reveal, { ...reveal, id: "repeat" }, open, { ...open, id: "again" },
      { id: "chat", type: "unlock_chat", chat_id: "park_chat" },
      { id: "account", type: "unlock_social_profile", app_id: "lantern", profile_id: "night_lantern" },
    ];
  });
  const start = createInitialStoryState(game);
  let state = start;
  for (const next of ["repeat", "open", "again", "chat"]) {
    const previous = state;
    state = step(game, state);
    assert.equal(state.cursor.commandId, next);
    assert.deepEqual(stepStory(game, state, previous.cursor), { status: "rejected", reason: "STALE_CURSOR", state });
    assert.deepEqual(state, { ...start, contacts: state.contacts, cursor: state.cursor });
    if (next === "open" || next === "chat") assert.deepEqual(state.contacts, previous.contacts);
    assert.deepEqual(parseSave(game, "current", JSON.stringify(createCurrentSave(game, state, savedAt))).story, state);
    const visible = getContactView(game, state).contacts;
    if (["repeat", "open"].includes(next)) assert.deepEqual(visible, []);
    else assert.deepEqual(visible[0].links.map(l => l.id), ["public"]);
  }
  state = step(game, state);
  assert.deepEqual(getContactView(game, state).contacts[0].links.map(l => l.id), ["talk", "public"]);
  state = step(game, state);
  assert.deepEqual(getContactView(game, state).contacts[0].links.map(l => l.id), ["talk", "public", "alias"]);
});

for (const index of [0, 1]) {
  test(`contact command ${index} checks legacy snapshots, tampering and invalid targets`, async () => {
    const game = await load(f => f.episode.commands.splice(0, index));
    const state = createInitialStoryState(game);
    const after = step(game, state);
    for (const snapshot of [createCurrentSave(game, state, savedAt), createSlotSave(game, "early", state, savedAt)]) {
      delete snapshot.story.contacts;
      const parse = story => parseSave(game, snapshot.kind, JSON.stringify({ ...snapshot, story }));
      assert.deepEqual(parse(snapshot.story).story, state);
      assert.deepEqual(parse(after).story, after);
      for (const facts of [undefined, null, state.contacts, { ...after.contacts, extra: true },
        { ...after.contacts, availableContactIds: ["neighbor", "neighbor"] },
        { ...after.contacts, revealedLinks: [...after.contacts.revealedLinks, alias] },
        { ...after.contacts, revealedLinks: [null] },
        { ...after.contacts, revealedLinks: [{ contactId: "guide", linkId: "missing" }] }]) {
        const forged = { ...after, contacts: facts };
        assert.equal(isValidStoryState(game, forged), false);
        assert.equal(stepStory(game, forged, forged.cursor).reason, "INVALID_CONTACT_STATE");
        assert.deepEqual(getContactView(game, forged).contacts, []);
        assert.throws(() => parse(forged), { code: "INCOMPATIBLE_STORY" });
      }
    }
    const command = game.chapters[0].episodes[0].commands[0];
    command[index ? "link_id" : "contact_id"] = "missing";
    assert.deepEqual(stepStory(game, state, state.cursor), { status: "rejected", reason: "INVALID_CONTACT_COMMAND", state });
    const pending = new Set();
    const reasons = [];
    const playback = createPhonePlayback(game, {
      media: await prepareGameMedia(game, { find }), now: () => 0, readStory: () => state,
      schedule(delay, fn) { pending.add(fn); return () => pending.delete(fn); },
      commitStory: assert.fail, reportRejection: reason => reasons.push(reason),
    });
    playback.update(messenger, 1, false);
    const [callback] = pending;
    pending.delete(callback);
    callback();
    callback();
    assert.equal(pending.size, 0);
    assert.deepEqual(reasons, ["INVALID_CONTACT_COMMAND"]);
  });
}

async function harness(game) {
  const media = await prepareGameMedia(game, { find });
  const old = createCurrentSave(game, createInitialStoryState(game), savedAt);
  delete old.story.contacts;
  const profile = createProfileSave(game, { gameId: game.manifest.id, openedMediaIds: ["park"] });
  const files = new Map([["current", JSON.stringify(old)], ["profile", JSON.stringify(profile)]]);
  const writes = [];
  const callbacks = new Set();
  const key = address => address.slotId ?? address.kind;
  let fail = false;
  const repository = createSaveRepository({
    async read(address) { return files.get(key(address)) ?? null; },
    async write(address, json) {
      if (fail) throw new Error("storage offline");
      writes.push(key(address));
      files.set(key(address), json);
    },
    async listSlots() { return [...files.keys()].filter(k => k.startsWith("slot-")); },
  });
  return {
    callbacks, files, writes,
    setFailure(value) { fail = value; },
    async open() {
      const result = await openPersistentSession(game, {
        media, repository, savedAt: () => savedAt, now: () => 0,
        schedule(delay, callback) {
          assert.equal(delay, 0);
          callbacks.add(callback);
          return () => callbacks.delete(callback);
        },
      });
      assert.equal(result.status, "ready", result.error?.message);
      return result.session;
    },
    tick() {
      assert.equal(callbacks.size, 1);
      const [callback] = callbacks;
      callbacks.delete(callback);
      callback();
      callback();
    },
  };
}

test("context tokens, paused bootstrap, autosave retry, branch replay, slots and restart", async () => {
  const game = await load(f => {
    f.episode = f.branch;
    f.game.chapters[0].episodes.push({ id: "identity", file: "identity.json" }, { id: "finish", file: "finish.json" });
  });
  const h = await harness(game);
  const originalProfile = h.files.get("profile");
  let session = await h.open();
  const start = session.getStory();
  const request = (linkId, contactId = "neighbor") => ({ contactId, linkId, contextToken: session.getView().contactContextToken });
  session.activate(messenger);
  const [stale] = h.callbacks;
  session.activate(contacts);
  stale();
  assert.equal(session.accelerate(start.cursor), false);
  assert.equal(h.callbacks.size, 0);
  assert.equal(session.getContactDestination(request("alias")), undefined);
  assert.equal(session.getContactDestination(request("talk", "guide")), undefined);
  assert.equal(session.getContactDestination(request("missing")), undefined);
  const talk = request("talk");
  assert.deepEqual(session.getContactDestination(talk), { type: "chat", chatId: "park_chat" });
  assert.deepEqual(session.getContactDestination(request("public")), {
    type: "social_profile", appId: "courtyard", profileId: "mira_courtyard",
  });
  assert.equal(session.getContactView().contacts.length, 1);
  assert.equal(session.getView().context.screen, "contacts");
  session.activate({ screen: "home" });
  session.activate(contacts);
  assert.equal(session.getContactDestination(talk), undefined);
  await session.flush();
  assert.deepEqual(h.writes, []);
  assert.equal(session.getStory(), start);
  assert.equal("contacts" in JSON.parse(h.files.get("current")).story, false);
  await session.saveSlot("slot-start");
  h.setFailure(true);
  session.activate(messenger);
  h.tick();
  await assert.rejects(session.flush(), /storage offline/);
  assert.equal(session.getAutosaveStatus().status, "error");
  assert.equal(session.getStory().cursor.commandId, "ask");
  h.setFailure(false);
  await session.retryAutosave();
  assert.deepEqual(h.writes, ["slot-start", "current"]);
  assert.deepEqual(JSON.parse(h.files.get("current")).story, session.getStory());
  await session.saveSlot("slot-choice");
  session.activate(park);
  assert.equal(session.selectChoice(session.getStory().cursor, "yes"), true);
  h.tick();
  const [reveal] = h.callbacks;
  for (const context of [contacts, messenger, { screen: "settings" }, { screen: "gallery" },
    { screen: "social", appId: "lantern" }, { screen: "chat", chatId: "other_chat" }, { screen: "home" }]) {
    session.activate(context);
    reveal();
    assert.equal(h.callbacks.size, 0);
    assert.equal(session.getStory().cursor.commandId, "recognize");
  }
  session.activate(contacts);
  const destination = session.getContactDestination(request("talk"));
  session.activate({ screen: "chat", chatId: destination.chatId });
  await session.flush();
  const count = h.writes.length;
  h.tick();
  const [obsoleteJoin] = h.callbacks;
  session.activate(contacts);
  await session.flush();
  assert.equal(h.writes.length, count + 1);
  const known = session.getStory();
  assert.deepEqual(known.social, start.social);
  assert.equal(known.cursor.commandId, "join");
  assert.deepEqual(JSON.parse(h.files.get("current")).story, known);
  await session.saveSlot("slot-known");
  const oldAction = request("alias");
  session = await h.open();
  session.activate(contacts);
  assert.equal(session.getContactDestination(oldAction), undefined);
  const action = request("alias");
  assert.deepEqual(session.getContactDestination(action), { type: "social_profile", appId: "lantern", profileId: "night_lantern" });
  assert.deepEqual(session.getStory(), known);
  session.activate(park);
  h.tick();
  await session.flush();
  const joined = session.getStory();
  const [end] = h.callbacks;
  await session.loadSlot("slot-choice");
  obsoleteJoin();
  end();
  session.activate(contacts);
  assert.equal(session.getContactDestination(action), undefined);
  assert.equal(session.getContactDestination(request("alias")), undefined);
  assert.equal(session.getContactView().contacts.length, 2);
  session.activate(park);
  assert.equal(session.selectChoice(session.getStory().cursor, "no"), true);
  h.tick();
  session.activate(contacts);
  const skipped = session.getStory();
  assert.deepEqual(skipped.visitedEpisodeIds, ["social", "finish"]);
  assert.deepEqual(skipped.cursor, joined.cursor);
  assert.equal(session.getContactDestination(request("alias")), undefined);
  const slot = createSlotSave(game, "check", skipped, savedAt);
  for (const patch of [{ contacts: joined.contacts }, { visitedEpisodeIds: joined.visitedEpisodeIds },
    { messages: joined.messages, variables: joined.variables }]) {
    const forged = { ...slot, story: { ...skipped, ...patch } };
    assert.throws(() => parseSave(game, "slot", JSON.stringify(forged)), { code: "INCOMPATIBLE_STORY" });
  }
  await session.loadSlot("slot-start");
  assert.deepEqual(session.getStory(), start);
  await session.loadSlot("slot-known");
  assert.deepEqual(session.getStory(), known);
  await session.startNewStory();
  assert.deepEqual(session.getStory(), start);
  assert.deepEqual(session.getCollection().openedMediaIds, ["park"]);
  assert.deepEqual(JSON.parse(h.files.get("profile")), {
    ...JSON.parse(originalProfile), readMessageIds: ["ask_about_name", "ask_about_walk"],
  });
  assert.equal((await session.listSlots()).length, 3);
  assert.equal(h.callbacks.size, 0);
});

test("contact links cannot satisfy a gate, its chat controls the following reveal", async () => {
  const game = await load(f => {
    f.episode.commands[0] = {
      id: "gate", type: "wait_for_action", chat_id: "park_chat",
      action: { type: "subscribe_social_profile", app_id: "courtyard", profile_id: "mira_courtyard" },
    };
  });
  const h = await harness(game);
  const session = await h.open();
  session.activate(park);
  session.activate(contacts);
  const destination = session.getContactDestination({
    contactId: "neighbor", linkId: "public", contextToken: session.getView().contactContextToken,
  });
  assert.equal(session.getStory().cursor.commandId, "gate");
  assert.deepEqual(session.getStory().social.subscribedProfileIds, []);
  session.activate({ screen: "social", appId: destination.appId });
  assert.ok(session.subscribeToSocialProfile({ ...destination, contextToken: session.getView().socialContextToken }));
  session.activate({ screen: "social", appId: destination.appId, postId: "park_view" });
  assert.equal(session.submitSocialComment({
    appId: destination.appId, postId: "park_view", optionId: "ask_route",
    contextToken: session.getView().socialContextToken,
  }).status, "applied");
  const social = session.getStory().social;
  session.activate(park);
  h.tick();
  session.activate(messenger);
  assert.equal(h.callbacks.size, 0);
  session.activate(contacts);
  assert.equal(session.getStory().cursor.commandId, "recognize");
  session.activate(park);
  h.tick();
  session.activate(contacts);
  await session.flush();
  assert.deepEqual(session.getStory().social.subscribedProfileIds, ["mira_courtyard"]);
  assert.deepEqual(session.getStory().social.viewedPostIds, []);
  assert.equal(session.getStory().contacts.revealedLinks.at(-1).linkId, "alias");
  await session.saveSlot("slot-comment");
  await session.startNewStory();
  assert.deepEqual(session.getStory().social.commentStories, []);
  assert.deepEqual(session.getCollection().openedMediaIds, ["park", "bridge"]);
  await session.loadSlot("slot-comment");
  assert.deepEqual(session.getStory().social, social);
  assert.deepEqual(session.getSocialPost("courtyard", "park_view").commentStory, { status: "waiting", nodeId: "route" });
});

test("character avatars share local validation while preserving contact and profile identities", async () => {
  const avatarPath = "portraits/mira.jpg";
  const old = await load();
  const game = await load(files => { files.characters[1].avatar_path = avatarPath; });
  const portrait = { ...find("media/clouds.jpeg"), url: "/" + avatarPath };
  const lookup = path => path === avatarPath ? portrait : find(path);
  const media = await prepareGameMedia(game, { find: lookup });
  const state = createInitialStoryState(game);
  assert.deepEqual(state, createInitialStoryState(old));
  assert.equal(media.resolveCharacterAvatar("mira").url, portrait.url);
  assert.equal(media.resolveCharacterAvatar("player"), undefined);
  assert.equal(getContactView(game, state, media).contacts[0].avatar.url, "/media/clouds.jpeg");
  assert.notEqual(media.resolveSocialAvatar("night_lantern")?.url, portrait.url);
  assert.throws(() => media.resolve(avatarPath), { code: "UNKNOWN_MEDIA" });

  const withFallback = await load(files => {
    files.characters[1].avatar_path = avatarPath;
    delete files.contacts[0].avatar_path;
    delete files.social.profiles[1].avatar_path;
  });
  const fallbackMedia = await prepareGameMedia(withFallback, { find: lookup });
  assert.equal(getContactView(withFallback, createInitialStoryState(withFallback), fallbackMedia).contacts[0].avatar.url, portrait.url);
  assert.equal(fallbackMedia.resolveSocialAvatar("night_lantern"), undefined);

  for (const [path, code] of [
    ["https://example.org/a.png", "INVALID_PATH"],
    ["portraits/../a.png", "INVALID_PATH"],
    ["portrait.gif", "INVALID_MEDIA_EXTENSION"],
    ["media/park.png", "CHARACTER_AVATAR_IS_STORY_MEDIA"],
    [false, "INVALID_STRUCTURE"],
  ]) {
    await assert.rejects(load(files => { files.characters[1].avatar_path = path; }), error => {
      assert.ok((error.errors ?? [error]).some(item =>
        item.code === code && item.file === "characters.json" && item.fieldPath === "/1/avatar_path"));
      return true;
    });
  }
  await assert.rejects(prepareGameMedia(game, { find: path => path === avatarPath ? undefined : find(path) }),
    { code: "MEDIA_UNREADABLE", file: "characters.json", fieldPath: "/1/avatar_path" });
  await assert.rejects(prepareGameMedia(game, { find: path => path === avatarPath ? find("media/park.png") : find(path) }),
    { code: "INVALID_MEDIA_CONTENT", file: "characters.json", fieldPath: "/1/avatar_path" });
});
