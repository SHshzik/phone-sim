import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "vite";

const appRoot = fileURLToPath(new URL("../", import.meta.url));

async function buildFixture(t, editPackage, {
  packageSource = "tests/fixtures/game-v1-media", packageFolder = "game",
} = {}) {
  const temp = await mkdtemp(join(tmpdir(), "phonesim-media-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, "project");
  const dist = join(temp, "dist");
  const game = join(root, packageFolder);
  await mkdir(root);
  await cp(join(appRoot, "src"), join(root, "src"), { recursive: true });
  await cp(join(appRoot, packageSource), game, { recursive: true });
  await editPackage?.(game, temp);

  // Export the same production loader used by main.tsx for headless execution.
  const entry = join(root, "probe.mjs");
  await writeFile(entry, 'export { loadBundledGame } from "./src/platform/bundled-game.ts";\n');
  const previousPackage = process.env.PHONESIM_PACKAGE;
  process.env.PHONESIM_PACKAGE = packageFolder;
  try {
    await build({
      root,
      configFile: join(appRoot, "vite.config.ts"),
      logLevel: "error",
      build: { outDir: dist, rollupOptions: { input: entry, preserveEntrySignatures: "strict" } },
    });
  } finally {
    if (previousPackage === undefined) delete process.env.PHONESIM_PACKAGE;
    else process.env.PHONESIM_PACKAGE = previousPackage;
  }
  await rm(root, { recursive: true });

  const files = await readdir(join(dist, "assets"));
  const probe = files.find((name) => /^probe-.*\.js$/.test(name));
  assert.ok(probe, "production entry chunk is in dist");
  const { loadBundledGame } = await import(pathToFileURL(join(dist, "assets", probe)).href);
  return { dist, files, loadBundledGame };
}

function readOnlyDist(t, dist) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(url);
    assert.match(url, /^\/assets\/[^/?#]+$/);
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    try {
      return new Response(await readFile(join(dist, decodeURIComponent(url))));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return new Response(null, { status: 404 });
    }
  });
  return requests;
}

test("production build serves a replaced author's media by ID from dist alone", async (t) => {
  const { dist, files, loadBundledGame } = await buildFixture(t, async (game) => {
    // Authors can change a path and file name without touching the application.
    await rename(join(game, "media/park.png"), join(game, "media/Фото парка.PNG"));
    const registry = join(game, "media.json");
    const entries = JSON.parse(await readFile(registry, "utf8"));
    entries[0].path = "media/Фото парка.PNG";
    await writeFile(registry, JSON.stringify(entries));
  });
  const requests = readOnlyDist(t, dist);
  const { game, media } = await loadBundledGame();
  assert.equal(game.manifest.id, "media_fixture");
  assert.equal(media.resolve("park_chat").path, "media/Фото парка.PNG");
  const expected = [
    ["park_chat", "park.png", "image/png"], ["clouds", "clouds.jpeg", "image/jpeg"],
    ["bridge", "bridge.JPG", "image/jpeg"], ["bench", "bench.webp", "image/webp"],
    ["fountain", "fountain.gif", "image/gif"],
  ];
  assert.equal(requests.length, expected.length);

  for (const [id, file, mime] of expected) {
    const resource = media.resolve(id);
    assert.equal(resource.mimeType, mime);
    const output = decodeURIComponent(resource.url.slice("/assets/".length));
    assert.ok(files.includes(output));
    assert.ok(requests.includes(resource.url));
    assert.deepEqual(
      await readFile(join(dist, "assets", output)),
      await readFile(join(appRoot, "tests/fixtures/game-v1-media/media", file)),
    );
  }
  assert.throws(() => media.resolve("/assets/fountain.gif"), { code: "UNKNOWN_MEDIA" });

  await rm(join(dist, decodeURIComponent(media.resolve("park_chat").url)));
  await assert.rejects(loadBundledGame(), { code: "MEDIA_UNREADABLE", fieldPath: "/0/path" });
});

test("the production media index excludes symlinked files and directories outside the package", async (t) => {
  const { dist, files, loadBundledGame } = await buildFixture(t, async (game, temp) => {
    const external = join(temp, "elsewhere");
    await mkdir(external);
    await rename(join(game, "media/park.png"), join(external, "park.png"));
    await symlink(join(external, "park.png"), join(game, "media/park.png"));
    await symlink(external, join(game, "external"));
  });
  assert.ok(!files.some((name) => name.startsWith("park-")));
  const requests = readOnlyDist(t, dist);
  await assert.rejects(loadBundledGame(), {
    code: "MEDIA_UNREADABLE", file: "media.json", fieldPath: "/0/path", message: /park_chat.*media\/park\.png/,
  });
  assert.deepEqual(requests, []);
});


test("PHONESIM_PACKAGE bundles the social registry and its local assets for production", async (t) => {
  const { dist, loadBundledGame } = await buildFixture(t, async (game) => {
    const manifestPath = join(game, "game.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.chapters[0].episodes.find(({ id }) => id === "with_publication").file = "with-action-waits.json";
    await writeFile(manifestPath, JSON.stringify(manifest));
    await mkdir(join(game, "media"));
    for (const asset of ["clouds.jpeg", "park.png", "bridge.JPG", "bench.webp", "fountain.gif"]) {
      await cp(join(appRoot, "tests/fixtures/game-v1-media/media", asset), join(game, "media", asset));
    }
  }, { packageSource: "tests/fixtures/game-v1-social", packageFolder: "game-social-probe" });
  const requests = readOnlyDist(t, dist);
  const { game, media } = await loadBundledGame();
  assert.equal(game.manifest.id, "social_fixture");
  assert.deepEqual(game.social.apps.map(({ id }) => id), ["courtyard", "lantern"]);
  const [hello, notice, plans, parkView] = game.social.posts;
  assert.deepEqual(hello.comments, [{ id: "greeting", profile_id: "mira_courtyard", text: "Рада всех видеть." }]);
  assert.deepEqual(hello.comment_options, [{ id: "greeting", text: "Привет!" }]);
  assert.deepEqual(notice.comments, [
    { id: "greeting", profile_id: "lantern_editor", text: "Заходите почаще." },
    { id: "owl_note", profile_id: "night_lantern", text: "Загляну вечером." },
  ]);
  assert.deepEqual(notice.comment_options, [
    { id: "greeting", text: "Спасибо за приглашение!" },
    { id: "see_you", text: "До встречи!", next_node_id: "meeting" },
  ]);
  const nodes = notice.comment_story.nodes;
  assert.deepEqual(nodes.map(({ id }) => id), ["meeting", "park_route", "bridge_route", "finish"]);
  assert.deepEqual(nodes.map(({ options }) => options?.map(({ next_node_id }) => next_node_id)), [
    ["park_route", "bridge_route", undefined], ["finish"], ["finish"], undefined,
  ]);
  assert.deepEqual(nodes[0].replies.map(({ profile_id }) => profile_id), ["lantern_editor", "night_lantern"]);
  assert.equal(hello.comment_story, undefined);
  assert.equal(plans.comment_story, undefined);
  assert.equal(parkView.comment_options[0].next_node_id, "route");
  assert.deepEqual(parkView.comment_story.nodes[0].options, [{ id: "thanks", text: "Спасибо, нашёл!" }]);
  assert.equal(game.social.profiles.find(({ id }) => id === "night_lantern").initially_available, false);
  assert.equal(plans.comments, undefined);
  assert.equal(plans.comment_options, undefined);
  assert.deepEqual(game.social.posts.at(-1).media_ids, ["fountain", "park"]);
  const waits = game.chapters[0].episodes[1].commands.filter(({ type }) => type === "wait_for_action");
  assert.deepEqual(waits.map(({ action }) => action), [
    { type: "subscribe_social_profile", app_id: "courtyard", profile_id: "mira_courtyard" },
    { type: "view_social_post", app_id: "lantern", post_id: "walk" },
    { type: "view_social_post", app_id: "lantern", post_id: "walk" },
  ]);
  for (const [resource, mimeType] of [
    [media.resolveSocialAvatar("mira_courtyard"), "image/jpeg"],
    [media.resolve("park"), "image/png"],
    [media.resolve("bridge"), "image/jpeg"],
    [media.resolve("bench"), "image/webp"],
    [media.resolve("fountain"), "image/gif"],
  ]) {
    assert.equal(resource.mimeType, mimeType);
    assert.ok(requests.includes(resource.url));
  }
  assert.equal(requests.length, 5);
});

for (const [folder, id, mediaCount] of [
  ["game", "same_table", 4],
  ["game-coursework", "coursework_photos", 5],
  ["game-until-saturday", "until_saturday", 0],
]) {
  test(`production loader loads ${folder} without a social registry`, async (t) => {
    const { dist, loadBundledGame } = await buildFixture(t, undefined, { packageSource: folder, packageFolder: folder });
    const requests = readOnlyDist(t, dist);
    const { game } = await loadBundledGame();
    assert.equal(game.manifest.id, id);
    assert.equal(game.social, undefined);
    assert.equal(requests.length, mediaCount);
  });
}

test("PHONESIM_PACKAGE bundles Свет в окне with both chapters and the original PNG bytes", async (t) => {
  const { dist, loadBundledGame } = await buildFixture(t, undefined, {
    packageSource: "game-social-actions", packageFolder: "game-social-actions",
  });
  const requests = readOnlyDist(t, dist);
  const { game, media } = await loadBundledGame();
  assert.equal(game.manifest.id, "social_actions");
  assert.deepEqual(game.chapters.map(({ episodes }) => episodes[0].id), ["before_dark", "after_dark"]);
  assert.equal(requests.length, 4);
  for (const entry of game.media) {
    const resource = media.resolve(entry.id);
    assert.deepEqual(await readFile(join(dist, decodeURIComponent(resource.url))),
      await readFile(join(appRoot, "game-social-demo", entry.path)));
  }
});

for (const [folder, id] of [
  ["game-social-demo", "social_demo"],
  ["game-social-comments", "social_comments"],
  ["game-polls-contacts", "polls_contacts"],
]) {
  test(`production loader loads ${folder} with its own registries`, async t => {
    const { dist, loadBundledGame } = await buildFixture(t, undefined, { packageSource: folder, packageFolder: folder });
    readOnlyDist(t, dist);
    const { game } = await loadBundledGame();
    assert.equal(game.manifest.id, id);
    assert.equal(game.contacts?.length, id === "polls_contacts" ? 2 : undefined);
  });
}

test("Два берега embeds both chapters and all five original JPEGs", async t => {
  const folder = "game-distance-evening";
  const { dist, loadBundledGame } = await buildFixture(t, undefined, { packageSource: folder, packageFolder: folder });
  const requests = readOnlyDist(t, dist);
  const { game, media } = await loadBundledGame();
  assert.equal(game.manifest.id, "distance_evening");
  assert.deepEqual(game.chapters.map(chapter => chapter.id), ["before", "after"]);
  assert.equal(requests.length, 5);
  for (const entry of game.media) {
    const resource = media.resolve(entry.id);
    assert.equal(resource.mimeType, "image/jpeg");
    assert.deepEqual(await readFile(join(dist, decodeURIComponent(resource.url))),
      await readFile(join(appRoot, folder, entry.path)));
  }
});
