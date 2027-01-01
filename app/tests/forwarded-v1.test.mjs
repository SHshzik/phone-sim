import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createInitialStoryState, getChatMessageViews, restoreStoryState, selectChoice, stepStory } from "../src/story-execution.ts";

const intro = "chapters/chapter_01/introduction.json";
const block = { source: "Другой разговор", messages: [
  { id: "first", author: "Незнакомый", text: "Добрый день!" },
  { id: "second", author: "Мира", text: "Спасибо." },
] };
const command = { id: "forward", type: "message", message_id: "forwarded", chat_id: "park_chat", sender_id: "mira", forwarded: block };
const choice = { id: "reply", type: "choice", chat_id: "park_chat", options: [{ id: "send", message_id: "fwd_reply", text: "Вот ответ", forwarded: block }] };

async function load(commands, group = false) {
  return loadValidatedGamePackage({ async readText(path) {
    if (path === intro) return JSON.stringify({ id: "introduction", commands });
    const data = await readFile(new URL(`./fixtures/game-v1/${path}`, import.meta.url), "utf8");
    if (!group || !["characters.json", "chats.json"].includes(path)) return data;
    const value = JSON.parse(data);
    if (path === "characters.json") value.push({ id: "friend", display_name: "Друг" });
    else value[0].member_ids.push("friend");
    return JSON.stringify(value);
  } });
}
for (const group of [false, true]) test(`forwarded authored block is an ordinary delivery and choice in ${group ? "group" : "private"} chat`, async () => {
  const game = await load([command, choice], group);
  let state = createInitialStoryState(game);
  state = stepStory(game, state, state.cursor).state;
  assert.deepEqual(getChatMessageViews(game, state, "park_chat")[0].forwarded, block);
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].text, undefined);
  const selected = selectChoice(game, state, state.cursor, "send");
  assert.equal(selected.status, "applied");
  assert.equal(selected.state.messages[1].sender_id, "player");
  assert.deepEqual(selected.state.messages[1].forwarded, block);
  const restored = restoreStoryState(game, JSON.parse(JSON.stringify(selected.state)));
  assert.deepEqual(restored.messages, selected.state.messages);
  const tampered = JSON.parse(JSON.stringify(selected.state));
  tampered.messages[0].forwarded.messages[0].text = "Changed";
  assert.equal(restoreStoryState(game, tampered), undefined);
  assert.deepEqual(state.availableChatIds, ["park_chat"]);
});
test("rejects malformed or duplicate forwarded lines", async () => {
  for (const forwarded of [{ messages: [] }, { messages: [{ ...block.messages[0], media_id: "x" }] },
    { messages: [block.messages[0], block.messages[0]] }, { messages: [{ ...block.messages[0], text: " " }] }]) {
    await assert.rejects(load([{ ...command, forwarded }]));
  }
});
