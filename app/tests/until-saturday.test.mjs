import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";
import { bundledMediaPlugin } from "../scripts/bundled-media-plugin.mjs";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { openPersistentSession } from "../src/persistent-session.ts";
import { createSaveRepository } from "../src/platform/save-repository.ts";
import { createCurrentSave, createProfileSave, parseSave } from "../src/save-data.ts";
import { formatStoryDay } from "../src/story-calendar.ts";
import { formatChatPause } from "../src/story-duration.ts";
import { createInitialStoryState, formatStoryMinutes, getStoryTime } from "../src/story-execution.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const savedAt = "2026-12-27T18:00:00Z";
const chat = (chatId) => ({ screen: "chat", chatId });
const settings = { screen: "settings" };

async function bundledModule(t, folder) {
  const vite = await createServer({
    root, configFile: false, plugins: [bundledMediaPlugin(folder)], appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
  });
  t.after(() => vite.close());
  return vite.ssrLoadModule("/src/platform/bundled-game.ts");
}

test("the bundled text story plays both routes and restores them in a separate save namespace", async (t) => {
  const { loadBundledGame, bundledGameSource } = await bundledModule(t, "game-until-saturday");
  const { game, media } = await loadBundledGame();
  const old = await loadValidatedGamePackage((await bundledModule(t)).bundledGameSource);
  assert.equal(game.manifest.id, "until_saturday");
  assert.notEqual(game.manifest.id, old.manifest.id);
  assert.deepEqual(game.media, []);
  await assert.rejects(bundledGameSource.readText("chapters/chapter_01/meeting_point.json"), /отсутствует/);

  const files = new Map();
  const key = ({ gameId, kind, slotId }) => JSON.stringify([gameId, kind, slotId]);
  const repository = createSaveRepository({
    async read(address) { return files.get(key(address)) ?? null; },
    async write(address, json) { files.set(key(address), json); },
    async listSlots(gameId) {
      return Array.from(files.keys(), (value) => JSON.parse(value))
        .filter(([id, kind]) => id === gameId && kind === "slot").map(([, , slotId]) => slotId);
    },
  });
  for (const record of [createProfileSave(old), createCurrentSave(old, createInitialStoryState(old), savedAt)]) {
    await repository.write(old, { gameId: old.manifest.id, kind: record.kind }, record);
  }
  const oldRecords = [...files];

  const profileKey = key({ gameId: game.manifest.id, kind: "profile" });
  const oldProfile = createProfileSave(game);
  delete oldProfile.settings.showChoiceConsequences;
  const legacyBytes = JSON.stringify(oldProfile);
  files.set(profileKey, legacyBytes);
  assert.throws(() => parseSave(game, "profile", JSON.stringify({
    ...oldProfile, settings: { ...oldProfile.settings, showChoiceConsequences: null },
  })), { code: "INVALID_FIELD", field: "settings.showChoiceConsequences" });

  const callbacks = new Map();
  let time = 0;
  let session;
  async function reopen() {
    await session?.flush();
    session?.activate({ screen: "blocked" });
    assert.equal(callbacks.size, 0);
    const opened = await openPersistentSession(game, {
      media, repository, now: () => time, savedAt: () => savedAt,
      schedule(delay, callback) {
        callbacks.set(callback, time + delay);
        return () => callbacks.delete(callback);
      },
    });
    assert.equal(opened.status, "ready");
    session = opened.session;
  }
  function tick() {
    const [next] = [...callbacks].sort((a, b) => a[1] - b[1]);
    assert.ok(next, "a story step must be scheduled");
    const [callback, due] = next;
    callbacks.delete(callback);
    time = due;
    callback();
  }
  function reach(episodeId, commandId) {
    for (let count = 0; count < 40; count += 1) {
      const cursor = session.getStory().cursor;
      if (cursor.episodeId === episodeId && cursor.commandId === commandId) return;
      tick();
    }
    assert.fail(`Unreachable cursor ${episodeId}/${commandId}`);
  }
  function select(id) {
    const choice = session.getView().choice;
    assert.ok(choice);
    const option = choice.options.find((item) => item.id === id);
    assert.ok(option);
    assert.equal(session.selectChoice(choice.cursor, id), true);
    assert.equal(session.getStory().messages.at(-1).text, option.text);
  }
  function chatDates(chatId) {
    return [...new Set(session.getChatHistory(chatId).map(({ sentAtMinutes }) =>
      formatStoryDay(game.manifest.start_date, formatStoryMinutes(sentAtMinutes).day)))];
  }

  await reopen();
  assert.equal(session.getSettings().showChoiceConsequences, false);
  assert.equal(files.get(profileKey), legacyBytes);
  assert.deepEqual(session.getGallery(), []);
  session.setSettings({ ...session.getSettings(), autoReplies: true });
  session.activate(chat("lera"));
  reach("evening_call", "reaction");
  const before = session.getStory();
  assert.ok(before.messages.some(({ message_id }) => message_id === "meet"));
  assert.deepEqual(before.variables, { openness: 1, invite_anton: false });
  assert.equal(session.getView().choice.options[0].consequence_hint, "Продолжить разговор");
  assert.equal(callbacks.size, 0);
  session.activate(settings);
  await session.saveSlot("slot-1");
  session.setSettings({ ...session.getSettings(), showChoiceConsequences: true });
  assert.strictEqual(session.getStory(), before);
  await reopen();
  assert.deepEqual(session.getStory(), before);
  assert.equal(session.getSettings().showChoiceConsequences, true);

  for (const [reaction, route, otherRoute, decision, ending, routeMessage, lastMessage, minutes, openness] of [
    ["curious", "tell_me", "slow_down", "invite", "coffee_for_three", "playful", "walk", 1968, 2],
    ["pause", "slow_down", "tell_me", "two", "coffee_for_two", "space", "quiet_table", 1977, 0],
  ]) {
    session.activate(chat("lera"));
    select(reaction);
    reach(route, routeMessage);
    const waiting = session.getStory();
    session.activate({ screen: "gallery" });
    assert.equal(callbacks.size, 0);
    time += 60_000;
    assert.strictEqual(session.getStory(), waiting);
    await reopen();
    assert.deepEqual(session.getStory(), waiting);
    session.activate(chat("lera"));
    reach("train", "coffee");
    assert.equal(callbacks.size, 0);
    const joined = session.getStory();
    assert.deepEqual(joined.visitedEpisodeIds, ["evening_call", route, "train"]);
    assert.equal(joined.storyMinutes, minutes);
    assert.equal(joined.variables.openness, openness);
    assert.ok(joined.messages.some(({ message_id }) => message_id === routeMessage));
    assert.ok(joined.messages.every(({ message_id }) => !["playful", "space"].filter((id) => id !== routeMessage).includes(message_id)));
    select(decision);
    reach("train", "cafe_address");
    assert.equal(callbacks.size, 0);
    assert.equal(session.getView().route.chat.id, "saturday_chat");
    session.activate(chat("saturday_chat"));
    reach(ending, ending === "coffee_for_three" ? "three_cups" : "two_cups");
    assert.equal(callbacks.size, 0);
    session.activate(chat("lera"));
    while (callbacks.size) tick();
    const finished = session.getStory();
    assert.equal(finished.status, "story-completed");
    assert.equal(finished.messages.at(-1).message_id, lastMessage);
    assert.equal(finished.variables.invite_anton, decision === "invite");
    assert.ok(!finished.visitedEpisodeIds.includes(otherRoute));
    assert.equal(new Set(finished.messages.map(({ message_id }) => message_id)).size, finished.messages.length);
    await reopen();
    assert.deepEqual(session.getStory(), finished);
    assert.deepEqual(chatDates("lera"), ["31.12.2021", "01.01.2022"]);
    assert.deepEqual(chatDates("saturday_chat"), ["01.01.2022"]);
    const history = session.getChatHistory("lera");
    const boardingIndex = history.findIndex(({ message_id }) => message_id === "boarding");
    assert.equal(formatChatPause(history[boardingIndex - 1].sentAtMinutes, history[boardingIndex].sentAtMinutes),
      "13 часов 45 минут");
    assert.deepEqual(session.getGallery(), []);
    assert.deepEqual(session.getView().availableChats.map(({ id }) => id), ["lera", "saturday_chat"]);
    session.setSettings({ ...session.getSettings(), showChoiceConsequences: decision === "two" });
    await session.loadSlot("slot-1");
    assert.deepEqual(session.getStory(), before);
    assert.deepEqual(chatDates("lera"), ["31.12.2021"]);
    assert.equal(session.getSettings().showChoiceConsequences, decision === "two");
  }

  await session.startNewStory();
  assert.deepEqual(session.getStory(), createInitialStoryState(game));
  assert.deepEqual(getStoryTime(session.getStory()), { day: 1, hhmm: "19:00" });
  assert.deepEqual(chatDates("lera"), []);
  assert.equal(session.getSettings().showChoiceConsequences, true);
  assert.equal((await session.inspectSlot("slot-1")).status, "saved");
  assert.deepEqual([...files].slice(0, oldRecords.length), oldRecords);
  assert.deepEqual(await repository.listSlots(old.manifest.id), []);
});
