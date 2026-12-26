import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseStory } from "../src/story.ts";
import { openSession } from "../src/session.ts";
import { memoryStorage } from "../src/platform/storage.ts";

const readDemo = () => JSON.parse(readFileSync(new URL("../src/demo/story.json", import.meta.url), "utf8"));
const media = new Set(["hills.png", "signal.gif"]);
const story = parseStory(readDemo(), media);

async function reachChoice(session) {
  session.navigate("chat");
  for (let i = 0; i < 4; i++) await session.next(session.snapshot());
}

test("reports invalid types, missing media, duplicate IDs and invalid choice fields", () => {
  const cases = [
    [(demo) => { demo.steps[0].type = "unknown"; }, /steps\[0\].*тип/],
    [(demo) => { demo.steps[1].media = "absent.gif"; }, /absent.gif/],
    [(demo) => { demo.steps[1].id = demo.steps[0].id; }, /повтор ID/],
    [(demo) => { demo.steps[4].options[0].result = 7; }, /options\[0\].result/],
  ];
  for (const [mutate, error] of cases) {
    const demo = readDemo();
    mutate(demo);
    assert.throws(() => parseStory(demo, media), error);
  }
});

test("rejects stale timers after home, media viewer, hiding and rapid clicks", async () => {
  const session = await openSession(story, memoryStorage());
  session.navigate("chat");
  const homeTicket = session.snapshot();
  session.navigate("home");
  session.navigate("chat");
  await session.next(homeTicket);
  const viewerTicket = session.snapshot();
  session.showMedia("hills.png");
  await session.next(session.snapshot());
  session.showMedia(null);
  await session.next(viewerTicket);
  const hiddenTicket = session.snapshot();
  session.setVisible(false);
  await session.next(session.snapshot());
  session.setVisible(true);
  await session.next(hiddenTicket);
  assert.equal(session.snapshot().progress.cursor, 0);
  const ticket = session.snapshot();
  await Promise.all([session.next(ticket), session.next(ticket)]);
  assert.deepEqual(session.snapshot().progress.shown, ["hello"]);
});

test("restores manual choice before and after submission without replay", async () => {
  const storage = memoryStorage();
  await reachChoice(await openSession(story, storage));
  const pending = await openSession(story, storage);
  pending.navigate("chat");
  await pending.next(pending.snapshot());
  assert.equal(pending.snapshot().progress.waiting, "pick");
  await pending.answer(pending.snapshot(), "invalid");
  assert.equal(pending.snapshot().progress.waiting, "pick");
  const ticket = pending.snapshot();
  await Promise.all([pending.answer(ticket, "animation"), pending.answer(ticket, "photo")]);
  const resumed = await openSession(story, storage);
  resumed.navigate("chat");
  await resumed.next(resumed.snapshot());
  await resumed.answer(resumed.snapshot(), "photo");
  assert.equal(resumed.snapshot().progress.answer, "animation");
  assert.equal(resumed.snapshot().progress.cursor, 5);
});

test("restoring earlier progress preserves the global collection", async () => {
  const storage = memoryStorage();
  const instance = await openSession(story, storage);
  instance.navigate("chat");
  await instance.next(instance.snapshot());
  const early = await storage.read("progress");
  await reachChoice(instance);
  await storage.write("progress", early);
  const resumed = await openSession(story, storage);
  assert.deepEqual(resumed.snapshot().progress.shown, ["hello"]);
  assert.deepEqual(await storage.read("collection"), ["hills.png", "signal.gif"]);
});

test("exposes write errors and retries without skipping a step", async () => {
  const storage = memoryStorage();
  let diskFull = true;
  const instance = await openSession(story, {
    ...storage,
    async write(key, value) {
      if (diskFull) throw new Error("disk full");
      await storage.write(key, value);
    },
  });
  instance.navigate("chat");
  await instance.next(instance.snapshot());
  assert.match(instance.snapshot().error, /disk full/);
  assert.equal(instance.snapshot().progress.cursor, 0);
  assert.equal(instance.snapshot().busy, false);
  assert.equal(await storage.read("progress"), undefined);
  diskFull = false;
  await instance.next(instance.snapshot());
  assert.equal(instance.snapshot().error, null);
  assert.deepEqual((await storage.read("progress")).shown, ["hello"]);
});

test("rejects incompatible save without overwriting it", async () => {
  const storage = memoryStorage();
  const corrupted = { version: 1, gameId: story.gameId, cursor: 1, shown: [], waiting: null, answer: null };
  await storage.write("progress", corrupted);
  await assert.rejects(openSession(story, storage), /Автосохранение/);
  assert.deepEqual(await storage.read("progress"), corrupted);
});
