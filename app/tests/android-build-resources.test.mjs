import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareAndroidResources } from "../scripts/build-android.mjs";

test("Android resource staging preserves titles and isolates optional icons", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "phonesim-android-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const game = join(root, "game");
  await mkdir(game);
  const icon = join(game, "app-icon.png");
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=", "base64");
  await writeFile(icon, bytes);

  const custom = join(root, "custom");
  const title = "@Проверка  & О'Брайен 100%";
  await prepareAndroidResources(custom, game, title);
  assert.deepEqual(await readFile(join(custom, "drawable-nodpi", "phonesim_game_icon.png")), bytes);
  const xml = await readFile(join(custom, "values", "strings.xml"), "utf8");
  assert.ok(xml.includes('<string name="app_name" formatted="false">"@Проверка  &amp; О\'Брайен 100%"</string>'));
  assert.ok(xml.includes('<string name="main_activity_title">@string/app_name</string>'));

  await rm(icon);
  const fallback = join(root, "fallback");
  await prepareAndroidResources(fallback, game, "Другая игра");
  assert.deepEqual(await readdir(fallback), ["values"]);
  const fallbackXml = await readFile(join(fallback, "values", "strings.xml"), "utf8");
  assert.ok(fallbackXml.includes("Другая игра"));
  assert.ok(!fallbackXml.includes("Проверка"));

  await symlink(join(custom, "drawable-nodpi", "phonesim_game_icon.png"), icon);
  await assert.rejects(prepareAndroidResources(join(root, "invalid"), game, title), /app-icon\.png: ожидался обычный файл PNG/);
});
