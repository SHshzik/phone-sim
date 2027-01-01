import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createPhonePlayback } from "../src/phone-playback.ts";
import { createInitialStoryState, stepStory } from "../src/story-execution.ts";

const fixture = new URL("./fixtures/game-v1-media/", import.meta.url);

const incoming = (id, mediaId, chat = "park_chat") => ({
  id, type: "message", message_id: id, chat_id: chat, sender_id: "mira", media_id: mediaId,
  delay_ms: 60, advance_minutes: 1,
});

async function loadFixture({ gameId = "media_fixture", locked = false, overflow = false } = {}) {
  const game = await loadValidatedGamePackage({
    async readText(path) {
      if (path === "second.json") {
        return JSON.stringify({ id: "second", commands: [incoming("gif", "fountain", "aux")] });
      }
      const data = JSON.parse(await readFile(new URL(path, fixture), "utf8"));
      if (path === "game.json") {
        data.id = gameId;
        if (locked) data.initial_chat_ids = [];
        data.chapters.push({ id: "next_chapter", episodes: [{ id: "second", file: "second.json" }] });
      } else if (path === "chats.json") {
        data.push({ id: "aux", title: "Вторая переписка", member_ids: ["player", "mira"] });
      } else if (path === "media.json") {
        Object.assign(data.find(({ id }) => id === "bridge"), { nsfw: true, gallery_group: "Архив" });
      } else if (path === "attachments.json") {
        if (overflow) data.commands[1].advance_minutes = Number.MAX_SAFE_INTEGER;
        data.commands.splice(3, 1,
          { ...incoming("own_webp", "bench"), sender_id: "player" },
          incoming("repeat", "park_chat"),
          incoming("cloud", "clouds"),
          {
            id: "choose", type: "choice", chat_id: "park_chat", advance_minutes: 2,
            options: [{ id: "yes", message_id: "yes", text: "Да." }],
          },
          incoming("bridge", "bridge", "aux"),
        );
        if (locked) data.commands.shift();
      }
      return JSON.stringify(data);
    },
  });
  const files = new Set(game.media.map(({ path }) => path));
  const media = await prepareGameMedia(game, {
    find(path) {
      if (!files.has(path)) return undefined;
      return { url: `/bundled/${path}`, readBytes: () => readFile(new URL(path, fixture)) };
    },
  });
  return { game, media };
}

function session({ game, media }, { initialStory = createInitialStoryState(game), initialCollection } = {}) {
  let story = initialStory;
  let time = 0;
  const timers = new Map();
  const observations = [];
  const rejections = [];
  const resourceRequests = [];
  const playback = createPhonePlayback(game, {
    initialCollection,
    media: { resolve(id) { resourceRequests.push(id); return media.resolve(id); } },
    readStory: () => story,
    commitStory(next) {
      story = next;
      observations.push({ story, collection: playback.getCollection() });
    },
    reportRejection: (reason) => rejections.push(reason),
    now: () => time,
    schedule(delay, callback) {
      timers.set(callback, time + delay);
      return () => timers.delete(callback);
    },
  });
  return {
    playback, timers, observations, resourceRequests, rejections,
    state: () => story,
    open: (chatId = "park_chat", speed = 1) => playback.update({ screen: "chat", chatId }, speed, true),
    go: (screen) => playback.update({ screen }, 1, true),
    tick(ms) {
      time += ms;
      for (const [callback, due] of [...timers]) {
        if (due <= time && timers.delete(callback)) callback();
      }
    },
  };
}

const opened = (playback) => playback.getCollection().openedMediaIds;
const roundTrip = (data) => JSON.parse(JSON.stringify(data));
const messageIds = (state) => state.messages.map(({ message_id }) => message_id);

function reachPhoto(s) {
  assert.equal(s.open(), true);
  assert.equal(s.playback.accelerate(s.state().cursor), true); // greeting
  assert.equal(s.playback.accelerate(s.state().cursor), true); // PNG
}

test("shares message timing, pause and routing for text, media, choices and chapter boundaries", async () => {
  const s = session(await loadFixture());
  const { playback, timers } = s;
  assert.equal(s.open("park_chat", 2), true);
  assert.equal(playback.accelerate(s.state().cursor), true);
  const photoCursor = s.state().cursor;
  assert.deepEqual([...timers.values()], [300]);
  const [cancelledPhoto] = timers.keys();
  s.tick(120);
  s.go("gallery");
  assert.equal(playback.accelerate(photoCursor), false);
  assert.equal(timers.size, 0);
  assert.deepEqual(opened(playback), []);
  s.tick(900);
  s.open("aux");
  s.go("blocked");
  cancelledPhoto();
  assert.deepEqual(messageIds(s.state()), ["greeting"]);
  s.open("park_chat", 1);
  s.tick(179);
  assert.deepEqual(opened(playback), []);
  s.tick(1);
  assert.equal(playback.accelerate(photoCursor), false);
  assert.equal(s.state().storyMinutes, 545);
  const received = s.state().messages.at(-1);
  assert.deepEqual(received, {
    message_id: "park_photo", chat_id: "park_chat", sender_id: "mira", media_id: "park_chat", sentAtMinutes: 545,
  });
  assert.deepEqual(s.observations.at(-1), {
    story: s.state(), collection: { gameId: "media_fixture", openedMediaIds: ["park_chat"] },
  });

  // Even with auto-replies enabled, these prescribed outgoing attachments are manual.
  const replyCursor = s.state().cursor;
  assert.equal(timers.size, 0);
  s.tick(3000);
  assert.equal(playback.accelerate(replyCursor), false);
  assert.equal(playback.send(replyCursor), true);
  assert.equal(playback.send(replyCursor), false);
  assert.deepEqual(s.state().messages.at(-1), {
    message_id: "reply_photo", chat_id: "park_chat", sender_id: "player", media_id: "park_chat",
    text: "Сделала закладку.", sentAtMinutes: 547,
  });
  assert.equal(playback.send(s.state().cursor), true);
  assert.equal(playback.getMessageAttachment("park_chat", "own_webp").mimeType, "image/webp");
  assert.equal(playback.getGalleryResource("bench"), undefined);

  assert.equal(playback.accelerate(s.state().cursor), true); // Duplicate media ID, new incoming message.
  assert.equal(playback.accelerate(s.state().cursor), true); // Noncollectible JPEG.
  assert.equal(playback.getMessageAttachment("park_chat", "cloud").mimeType, "image/jpeg");
  assert.deepEqual(messageIds(s.state()), ["greeting", "park_photo", "reply_photo", "own_webp", "repeat", "cloud"]);
  assert.deepEqual(opened(playback), ["park_chat"]);
  assert.equal(playback.getGalleryResource("clouds"), undefined);

  const [cancelledChoice] = timers.keys();
  s.go("gallery");
  cancelledChoice();
  s.tick(0);
  assert.equal(s.state().cursor.commandId, "choose");
  s.open();
  s.go("blocked");
  s.tick(0);
  assert.equal(s.state().cursor.commandId, "choose");
  s.open();
  s.tick(0);
  assert.equal(s.state().messages.at(-1).text, "Да.");
  assert.equal(s.state().messages.at(-1).media_id, undefined);
  assert.equal(playback.getView().route.chat.id, "aux");
  assert.equal(timers.size, 0);
  assert.equal(playback.accelerate(s.state().cursor), false);
  s.open("aux");
  assert.equal(playback.accelerate(s.state().cursor), true); // JPEG with nsfw metadata.
  assert.equal(playback.getGalleryResource("bridge").nsfw, true);
  assert.equal(s.state().status, "episode-completed");
  s.go("gallery");
  s.tick(0);
  assert.equal(s.state().cursor.episodeId, "attachments");
  s.open();
  s.tick(0); // Last sent message was in aux.
  assert.equal(s.state().cursor.episodeId, "attachments");
  s.open("aux");
  s.tick(0);
  assert.equal(s.state().cursor.episodeId, "second");

  const gifCursor = s.state().cursor;
  assert.equal(playback.send(gifCursor), false);
  s.tick(60);
  assert.equal(playback.getMessageAttachment("aux", "gif").mimeType, "image/gif");
  const [finalTick] = timers.keys();
  s.go("blocked");
  finalTick();
  assert.equal(s.state().status, "episode-completed");
  s.open("aux");
  s.tick(0);
  finalTick();
  cancelledPhoto();
  assert.equal(s.state().status, "story-completed");
  assert.equal(s.state().messages.filter(({ media_id }) => media_id === "fountain").length, 1);
  assert.deepEqual(opened(playback), ["park_chat", "bridge", "fountain"]);
  assert.equal(timers.size, 0);
  assert.equal(s.state().messages.at(-1).sentAtMinutes, 554);
  assert.doesNotMatch(JSON.stringify(s.state()), /\/bundled\/|mimeType|gallery_group|openedMediaIds/);
});

test("exposes only the resources of received messages and opened slots in author order", async () => {
  const s = session(await loadFixture());
  const { playback, resourceRequests } = s;
  assert.deepEqual(playback.getGallery(), [
    { key: "park_chat", group: "Прогулка", status: "locked" },
    { key: "bridge", group: "Архив", status: "locked" },
    { key: "bench", status: "locked" },
    { key: "fountain", status: "locked" },
  ]);
  assert.equal(playback.getMessageAttachment("park_chat", "park_photo"), undefined);
  assert.equal(playback.getGalleryResource("park_chat"), undefined);
  assert.equal(playback.getGalleryResource("missing"), undefined);
  assert.deepEqual(resourceRequests, []);
  reachPhoto(s);
  assert.equal(playback.getMessageAttachment("aux", "park_photo"), undefined);
  assert.equal(playback.getMessageAttachment("missing", "park_photo"), undefined);
  assert.equal(playback.getMessageAttachment("park_chat", "future"), undefined);
  assert.equal(playback.getMessageAttachment("park_chat", "greeting"), undefined);
  const resource = playback.getGalleryResource("park_chat");
  assert.equal(resource, playback.getMessageAttachment("park_chat", "park_photo"));
  assert.equal(resource.kind, "image");
  assert.equal(resource.url, "/bundled/media/park.png");
  assert.deepEqual(playback.getGallery()[0],
    { key: "park_chat", group: "Прогулка", status: "opened", resource });
  assert.equal(playback.getGallery()[1].resource, undefined);

  // The slot order is the registry order even when collection snapshots use a different order.
  const reopened = session(await loadFixture(), {
    initialCollection: { gameId: "media_fixture", openedMediaIds: ["fountain", "bridge", "park_chat"] },
  }).playback;
  assert.deepEqual(reopened.getGallery().map(({ key, status }) => [key, status]),
    [["park_chat", "opened"], ["bridge", "opened"], ["bench", "locked"], ["fountain", "opened"]]);
  assert.equal(reopened.getGalleryResource("bridge").nsfw, true);
  assert.equal(reopened.getGalleryResource("fountain").kind, "gif");
});

test("restores receipt history and collection independently and rejects damaged snapshots", async () => {
  const fixture = await loadFixture();
  const s = session(fixture);
  const start = roundTrip(s.state());
  reachPhoto(s);
  const afterPhoto = roundTrip(s.state());
  const collection = roundTrip(s.playback.getCollection());
  const restored = session(fixture, { initialStory: afterPhoto });
  assert.deepEqual(restored.playback.getCollection(), collection);

  const earlier = session(fixture, { initialStory: start, initialCollection: collection });
  assert.equal(earlier.playback.getMessageAttachment("park_chat", "park_photo"), undefined);
  assert.equal(earlier.playback.getGalleryResource("park_chat").id, "park_chat");
  assert.deepEqual(earlier.state().messages, []);
  assert.ok(Object.isFrozen(earlier.playback.getCollection().openedMediaIds));
  assert.equal(earlier.playback.replaceStory(afterPhoto), true);
  assert.deepEqual(earlier.state(), afterPhoto);
  assert.deepEqual(earlier.playback.getCollection(), collection);
  assert.equal(s.playback.replaceStory(start), true);
  assert.deepEqual(s.state().messages, []);
  assert.deepEqual(s.playback.getCollection(), collection);
  assert.equal(s.playback.getView().context.screen, "home");

  const playerReply = stepStory(fixture.game, afterPhoto, afterPhoto.cursor).state;
  assert.equal(stepStory(fixture.game, playerReply, afterPhoto.cursor).reason, "STALE_CURSOR");
  for (const corrupt of [
    null, {}, { ...afterPhoto, gameId: "other" },
    ...[
      { media_id: "bench" }, { text: "" }, { media_id: undefined }, { sentAtMinutes: 0 },
      { sender_id: "player" }, { chat_id: "aux" }, { message_id: "other" }, { url: "/spoiler" },
    ].map((change) => {
      const bad = roundTrip(afterPhoto);
      Object.assign(bad.messages.at(-1), change);
      return bad;
    }),
    { ...afterPhoto, messages: [...afterPhoto.messages].reverse() },
    { ...afterPhoto, messages: [null, afterPhoto.messages[1]] },
    { ...playerReply, messages: [...playerReply.messages.slice(0, -1), { ...playerReply.messages.at(-1), text: undefined }] },
  ]) {
    assert.equal(s.playback.replaceStory(corrupt), false);
    assert.deepEqual(s.state(), start);
    assert.deepEqual(s.playback.getCollection(), collection);
  }
  for (const bad of [null, {}, { ...collection, openedMediaIds: "park_chat" },
    ...[["unknown"], ["clouds"], ["park_chat", "park_chat"], [null]].map((ids) => ({ ...collection, openedMediaIds: ids })),
  ]) {
    assert.throws(() => session(fixture, { initialCollection: bad }), /коллекци/i);
  }
  const anotherGame = await loadFixture({ gameId: "another_game" });
  assert.throws(() => session(anotherGame, { initialCollection: collection }), /другой игре/);
  assert.deepEqual(opened(session(anotherGame).playback), []);
});

test("locked chat, failed steps and stale callbacks cannot open anything", async () => {
  const locked = await loadFixture({ locked: true });
  const blocked = session(locked);
  assert.equal(blocked.open(), false);
  assert.equal(blocked.state().cursor.commandId, "show_park");
  assert.equal(stepStory(locked.game, blocked.state(), blocked.state().cursor).reason, "CHAT_LOCKED");
  assert.equal(blocked.playback.getView().route.reason, "CHAT_LOCKED");
  assert.deepEqual(opened(blocked.playback), []);

  const over = await loadFixture({ overflow: true });
  const failed = session(over);
  failed.open();
  assert.equal(failed.playback.accelerate(failed.state().cursor), true);
  const before = failed.state();
  const failedStep = stepStory(over.game, before, before.cursor);
  assert.equal(failedStep.reason, "TIME_OVERFLOW");
  assert.equal(failedStep.state, before);
  const [stale] = failed.timers.keys();
  assert.equal(failed.playback.accelerate(before.cursor), false);
  assert.deepEqual(failed.rejections, ["TIME_OVERFLOW"]);
  assert.equal(failed.state(), before);
  assert.deepEqual(opened(failed.playback), []);
  assert.equal(failed.playback.replaceStory(before), true);
  stale();
  assert.deepEqual(opened(failed.playback), []);
  assert.equal(failed.state(), before);
});

test("replacing a snapshot at the same cursor invalidates its old timer", async () => {
  const s = session(await loadFixture());
  s.open();
  s.playback.accelerate(s.state().cursor);
  const waiting = roundTrip(s.state());
  const [obsolete] = s.timers.keys();
  assert.equal(s.playback.replaceStory(waiting), true);
  assert.equal(s.timers.size, 0);
  s.open();
  obsolete();
  s.tick(599);
  assert.deepEqual(s.state(), waiting);
  assert.deepEqual(opened(s.playback), []);
  s.tick(1);
  assert.deepEqual(opened(s.playback), ["park_chat"]);
});

test("wallpaper access is limited to received static media, not outgoing-only or locked gallery items", async () => {
  const s = session(await loadFixture());
  const p = s.playback;
  assert.equal(p.getWallpaperResource("park_chat"), undefined);
  assert.equal(p.getWallpaperResource("bogus"), undefined);
  reachPhoto(s);
  assert.equal(p.getWallpaperResource("park_chat").id, "park_chat");
  assert.equal(p.send(s.state().cursor), true);
  assert.equal(p.send(s.state().cursor), true);
  assert.equal(p.getWallpaperResource("bench"), undefined);
  assert.equal(p.accelerate(s.state().cursor), true);
  assert.equal(p.accelerate(s.state().cursor), true);
  assert.equal(p.getWallpaperResource("clouds").id, "clouds");
  assert.equal(p.getWallpaperResource("fountain"), undefined);
  assert.equal(p.getWallpaperResource("bridge"), undefined);
});
