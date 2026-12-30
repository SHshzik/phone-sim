import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveBuildIdentity } from "../scripts/resolve-build-identity.mjs";

const manifest = JSON.parse(await readFile(new URL("../game-coursework/game.json", import.meta.url), "utf8"));

async function fixtureRoot(t) {
  const root = await mkdtemp(join(tmpdir(), "phonesim-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function writeManifest(root, folder, data) {
  const dir = join(root, folder);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "game.json"), JSON.stringify(data));
}

test("accepted packages have distinct Android and Tauri compatible identities", async () => {
  const coursework = await resolveBuildIdentity("game-coursework");
  assert.deepEqual(coursework, {
    packageFolder: "game-coursework", gameId: "coursework_photos",
    identifier: "dev.phonesim.game.courseworkz1photos", title: "Курсач",
  });
  assert.deepEqual(await resolveBuildIdentity("game-coursework"), coursework);
  const chloe = await resolveBuildIdentity("chloe_kat_chris");
  assert.deepEqual(chloe, {
    packageFolder: "chloe_kat_chris", gameId: "chloe_kat_chris",
    identifier: "dev.phonesim.game.chloez1katz1chris", title: "Хлоя, Кэт и Крис",
  });
  for (const { identifier } of [coursework, chloe]) {
    assert.match(identifier, /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/);
  }
});

test("folder and title changes preserve identity; a duplicate game ID fails", async (t) => {
  const root = await fixtureRoot(t);
  await writeManifest(root, "game", manifest);
  const original = await resolveBuildIdentity(undefined, root);
  assert.equal(original.packageFolder, "game");
  await rename(join(root, "game"), join(root, "renamed"));
  await writeManifest(root, "renamed", { ...manifest, title: "Другое название" });
  const renamed = await resolveBuildIdentity("renamed", root);
  assert.equal(renamed.identifier, original.identifier);
  assert.equal(renamed.title, "Другое название");

  await writeManifest(root, "game", manifest);
  await assert.rejects(resolveBuildIdentity("renamed", root), /renamed\/game\.json.*уже используется в .*game\/game\.json/);
  await assert.rejects(resolveBuildIdentity(undefined, root), /уже используется в .*renamed\/game\.json/);
});

test("hyphen, underscore and literal escape sequences do not collide", async (t) => {
  const root = await fixtureRoot(t);
  const ids = ["a-b", "a_b", "az0b", "az1b", "azzb"];
  const identifiers = new Set();
  for (const id of ids) await writeManifest(root, id, { ...manifest, id });
  for (const id of ids) identifiers.add((await resolveBuildIdentity(id, root)).identifier);
  assert.equal(identifiers.size, ids.length);
});

test("invalid package selection and metadata fail without a fallback", async (t) => {
  const root = await fixtureRoot(t);
  await writeManifest(root, "game", manifest);
  await assert.rejects(resolveBuildIdentity("absent", root), /absent\/game\.json/);
  for (const selection of ["", "../game", "game\n"]) {
    await assert.rejects(resolveBuildIdentity(selection, root), /PHONESIM_PACKAGE/);
  }
  await symlink(join(root, "game"), join(root, "linked"));
  await assert.rejects(resolveBuildIdentity("linked", root), /обычный каталог/);
  await mkdir(join(root, "broken"));
  await assert.rejects(resolveBuildIdentity("broken", root), /обычный файл game\.json/);
  await symlink(join(root, "game", "game.json"), join(root, "broken", "game.json"));
  await assert.rejects(resolveBuildIdentity("broken", root), /обычный файл game\.json/);
  await rm(join(root, "broken", "game.json"));
  await writeFile(join(root, "broken", "game.json"), "{");
  await assert.rejects(resolveBuildIdentity("broken", root), /broken\/game\.json/);
  for (const [data, error] of [
    [{ id: "Bad.ID" }, /\/id/],
    [{ id: "az".repeat(150) }, /255 байт/],
    [{ title: 9 }, /\/title/],
    [{ title: "  " }, /title/],
    [{ title: "../Название" }, /title/],
    [{ format_version: 2 }, /\/format_version/],
  ]) {
    await writeManifest(root, "broken", { ...manifest, ...data });
    await assert.rejects(resolveBuildIdentity("broken", root), error);
  }
});
