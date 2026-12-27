import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { detectMediaMimeType } from "../src/media-content.ts";

const fixtures = new URL("./fixtures/", import.meta.url);
const mediaGame = new URL("game-v1-media/", fixtures);

async function loadGame(root = mediaGame, editRegistry) {
  return loadValidatedGamePackage({
    async readText(path) {
      const text = await readFile(new URL(path, root), "utf8");
      if (path !== "media.json" || !editRegistry) return text;
      const registry = JSON.parse(text);
      editRegistry(registry);
      return JSON.stringify(registry);
    },
  });
}

function mediaSource(overrides = new Map(), reads = []) {
  const paths = new Set(["park.png", "clouds.jpeg", "bridge.JPG", "bench.webp", "fountain.gif"]
    .map((file) => "media/" + file));
  return {
    find(path) {
      if (!paths.has(path)) return undefined;
      return {
        url: "/bundled/" + path,
        readBytes() {
          reads.push(path);
          return overrides.has(path) ? overrides.get(path)() : readFile(new URL(path, mediaGame));
        },
      };
    },
  };
}

test("resolves read-only metadata and checks each physical path only once", async () => {
  const game = await loadGame(mediaGame, (registry) => registry.push({ ...registry[0], id: "another" }));
  const before = JSON.stringify(game);
  const reads = [];
  const resolver = await prepareGameMedia(game, mediaSource(undefined, reads));
  assert.deepEqual(reads, game.media.slice(0, -1).map(({ path }) => path));
  assert.equal(JSON.stringify(game), before);
  const photo = resolver.resolve("park_chat");
  assert.ok(Object.isFrozen(photo));
  assert.deepEqual(photo, {
    ...game.media[0], url: "/bundled/media/park.png", mimeType: "image/png",
  });
  assert.equal(resolver.resolve("another").url, photo.url);
  assert.throws(() => resolver.resolve("../media/park.png"), { code: "UNKNOWN_MEDIA", file: "media.json" });
  assert.throws(() => resolver.resolve("toString"), { code: "UNKNOWN_MEDIA" });
  assert.match(resolver.decodeError("park_chat").message, /park_chat.*media\/park\.png/);
  assert.equal(resolver.decodeError("park_chat").code, "MEDIA_DECODE_FAILED");
});

test("old packages never consult the binary source", async () => {
  const game = await loadGame(new URL("game-v1/", fixtures));
  const resolver = await prepareGameMedia(game, { find() { assert.fail("Unexpected binary lookup"); } });
  assert.equal(game.media, undefined);
  assert.throws(() => resolver.resolve("park_chat"), { code: "UNKNOWN_MEDIA" });
});

test("loading reports the first unreadable or invalid registry entry with its ID and path", async () => {
  const missing = await loadGame(mediaGame, (registry) => { registry[0].path = "media/missing.png"; });
  await assert.rejects(prepareGameMedia(missing, mediaSource()), {
    code: "MEDIA_UNREADABLE", file: "media.json", fieldPath: "/0/path", message: /park_chat.*media\/missing\.png.*отсутствует/,
  });

  const game = await loadGame();
  await assert.rejects(prepareGameMedia(game, mediaSource(new Map([
    ["media/park.png", () => { throw new Error("read failure"); }],
  ]))), { code: "MEDIA_UNREADABLE", file: "media.json", fieldPath: "/0/path", message: /park_chat.*не удалось прочитать/ });
  await assert.rejects(prepareGameMedia(game, mediaSource(new Map([
    ["media/clouds.jpeg", () => readFile(new URL("media/park.png", mediaGame))],
  ]))), { code: "INVALID_MEDIA_CONTENT", file: "media.json", fieldPath: "/1/path", message: /clouds.*media\/clouds\.jpeg/ });
});

test("checks format headers, truncated files, substitutions and animation metadata", async () => {
  const samples = [
    ["media/park.png", "image/png"],
    ["media/clouds.jpeg", "image/jpeg"],
    ["media/bridge.JPG", "image/jpeg"],
    ["media/bench.webp", "image/webp"],
    ["media/fountain.gif", "image/gif"],
    ["../media-content/static87.gif", "image/gif"],
    ["../media-content/lossy.webp", "image/webp"],
  ];
  for (const [path, mime] of samples) {
    const bytes = await readFile(new URL(path, mediaGame));
    assert.equal(detectMediaMimeType(path, bytes), mime);
    for (const truncated of [bytes.subarray(0, 0), bytes.subarray(0, 8), bytes.subarray(0, bytes.length - 1)]) {
      assert.equal(detectMediaMimeType(path, truncated), undefined, path);
    }
    const wrongPath = mime === "image/png" ? "x.jpg" : "x.png";
    assert.equal(detectMediaMimeType(wrongPath, bytes), undefined, path);
  }
  for (const extension of ["png", "jpg", "gif", "webp"]) {
    for (const bytes of ["<html></html>", "<svg></svg>", "\0\0\0\x18ftypmp42"]) {
      assert.equal(detectMediaMimeType(`x.${extension}`, Buffer.from(bytes)), undefined);
    }
  }

  const apng = await readFile(new URL("media-content/animated.png", fixtures));
  assert.ok(apng.includes("acTL"));
  assert.equal(detectMediaMimeType("animated.png", apng), undefined);
  const animatedWebp = await readFile(new URL("media-content/animated.webp", fixtures));
  assert.equal(detectMediaMimeType("animated.webp", animatedWebp), undefined);
  assert.equal(detectMediaMimeType("animated.gif", animatedWebp), undefined);
  animatedWebp[20] &= ~0x02; // Even without the animation flag the ANIM/ANMF chunks are rejected.
  assert.equal(detectMediaMimeType("animated.webp", animatedWebp), undefined);
});
