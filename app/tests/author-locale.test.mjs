import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { authorTextCatalog, availableLanguages, localeCoverage, translatedText } from "../src/author-locale.ts";

const fixture = new URL("./fixtures/game-v1-start-point/", import.meta.url);
const read = file => readFile(new URL(file, fixture), "utf8");
async function source(dict, overrides = {}) {
  const manifest = JSON.parse(await read("game.json"));
  const files = { "game.json": JSON.stringify({ ...manifest, base_language: "ru", translations: [{ language: "en", file: "locale/en.json" }], ...overrides }),
    "locale/en.json": JSON.stringify(dict) };
  return { readText: file => Promise.resolve(files[file] ?? read(file)) };
}
test("optional author locales: stable keys, coverage and blank/missing fallback", async () => {
  const game = await loadValidatedGamePackage(await source({ "game/title": "Test package", "character/player/display_name": "" }));
  assert.deepEqual(availableLanguages(game), ["ru", "en"]);
  assert.equal(translatedText(game, "en", game.manifest.title, "game","title"), "Test package");
  assert.equal(translatedText(game, "en", "Original", "character","player","display_name"),"Original");
  assert.ok(localeCoverage(game,"en").missing.length > 0);
  assert.ok([...authorTextCatalog(game)].some(([key]) => key.startsWith("message/")));
  assert.equal(translatedText(game,"ru",game.manifest.title,"game","title"),game.manifest.title);
});
test("reject unknown keys, nonstrings, wrong placeholders and duplicate translations", async () => {
  await assert.rejects(loadValidatedGamePackage(await source({"bogus/key":"Oops"})), error => error.errors?.some(e => e.code === "UNKNOWN_TRANSLATION_KEY"));
  await assert.rejects(loadValidatedGamePackage(await source({"game/title":7})), error => error.code === "INVALID_TRANSLATION");
  await assert.rejects(loadValidatedGamePackage(await source({"game/title":"Hi {player_name}"})), error => error.errors?.some(e => e.code === "TRANSLATION_PLACEHOLDER_MISMATCH"));
  await assert.rejects(loadValidatedGamePackage(await source({}, {translations:[{language:"ru",file:"locale/en.json"}]})), error => error.code === "INVALID_TRANSLATION");
});
