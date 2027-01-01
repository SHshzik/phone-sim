import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { prepareGameMedia } from "../src/game-media.ts";
import { loadValidatedGamePackage } from "../src/game-package-validation.ts";
import { createInitialStoryState } from "../src/story-execution.ts";

test("the distributable cycle acceptance package is independent and validates all declared resources", async () => {
  const root = new URL("../game-cycle-acceptance/", import.meta.url);
  const game = await loadValidatedGamePackage({readText:path=>readFile(new URL(path, root), "utf8")});
  const media = await prepareGameMedia(game, {find:path=>({url:new URL(path,root).href,readBytes:()=>readFile(new URL(path,root))})});
  assert.equal(game.manifest.id,"cycle_acceptance_fixture");
  assert.equal(game.manifest.allow_player_name,true);
  assert.equal(game.manifest.start_points.length,2);
  assert.equal(game.manifest.translations[0].language,"en");
  assert.equal(game.social.apps.length,2);
  assert.equal(game.social.posts.filter(post=>post.poll).length,2);
  assert.equal(media.resolve("park").kind,"image");
  assert.equal(createInitialStoryState(game,"agreed","Тест").variables.agreed,true);
  assert.equal(createInitialStoryState(game,"discuss","Тест").variables.agreed,false);
});
