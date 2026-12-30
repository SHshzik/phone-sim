import assert from "node:assert/strict";
import test from "node:test";
import { formatChatPause } from "../src/story-duration.ts";

test("formats exact elapsed story time from 15 minutes onward", () => {
  assert.equal(formatChatPause(undefined, 720), undefined);
  for (const [minutes, label] of [
    [0, undefined], [14, undefined], [15, "15 минут"], [16, "16 минут"],
    [60, "1 час"], [90, "1 час 30 минут"], [120, "2 часа"], [600, "10 часов"],
    [1440, "1 день"], [2880, "2 дня"], [7370, "5 дней 2 часа 50 минут"],
  ]) {
    assert.equal(formatChatPause(720, 720 + minutes), label);
  }
  assert.equal(formatChatPause(720, 810, "en-US"), "1 hour 30 minutes");
});
