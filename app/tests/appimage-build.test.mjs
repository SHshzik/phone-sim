import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appImageConfig, assertSquarePngHeader } from "../scripts/build-appimage.mjs";
import { resolveBuildIdentity } from "../scripts/resolve-build-identity.mjs";

test("AppImage config uses a stable filename and preserves the author's display title", async () => {
  const windows = [{ title: "PhoneSim", width: 480 }, { label: "other", title: "Other" }];
  const chloe = await resolveBuildIdentity("chloe_kat_chris");
  const coursework = await resolveBuildIdentity("game-coursework");
  const original = appImageConfig(chloe, windows);
  const renamed = appImageConfig({ ...chloe, title: " Хлоя & О'Брайен {{name}} 100% 🚀 " }, windows);
  assert.equal(original.identifier, chloe.identifier);
  assert.equal(original.mainBinaryName, chloe.identifier);
  assert.equal(original.app.windows[0].title, chloe.title);
  assert.equal(renamed.productName, original.productName);
  assert.equal(renamed.app.windows[0].width, 480);
  assert.equal(renamed.app.windows[1], windows[1]);
  assert.equal(renamed.bundle.longDescription, "\\sХлоя & О'Брайен {{name}} 100% 🚀\\s");
  assert.notEqual(appImageConfig(coursework, windows).productName, original.productName);
  assert.equal(appImageConfig(coursework, windows).bundle.icon, undefined);
  const longId = "dev.phonesim.game." + "a".repeat(235);
  const long = appImageConfig({ identifier: longId, title: chloe.title }, windows);
  assert.equal(long.identifier, longId);
  assert.match(long.productName, /^dev\.phonesim\.bundle\.[a-f0-9]{64}$/);
});

test("icon preflight rejects a broken header and a rectangular PNG", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "phonesim-appimage-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "app-icon.png");
  const header = Buffer.from("89504e470d0a1a0a0000000d494844520000002000000020", "hex");
  await writeFile(path, header);
  await assertSquarePngHeader(path);
  header.writeUInt32BE(16, 20);
  await writeFile(path, header);
  await assert.rejects(assertSquarePngHeader(path), /квадратный PNG/);
  await writeFile(path, "invalid PNG");
  await assert.rejects(assertSquarePngHeader(path), /квадратный PNG/);
});
