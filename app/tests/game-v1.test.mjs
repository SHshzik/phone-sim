import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";

const ajv = new Ajv2020({ strict: true, allErrors: true });
const schemaRoot = new URL("../schemas/v1/", import.meta.url);
const fixtureRoot = new URL("./fixtures/game-v1/", import.meta.url);

const files = [
  ["game", "game.json"],
  ["characters", "characters.json"],
  ["chats", "chats.json"],
  ["episode", "chapters/chapter_01/introduction.json"],
];

function readJson(root, path) {
  return JSON.parse(readFileSync(new URL(path, root), "utf8"));
}

const validators = Object.fromEntries(files.map(([kind]) => {
  const schema = readJson(schemaRoot, `${kind}.schema.json`);
  // Ajv also checks each schema against the bundled draft 2020-12 meta-schema.
  return [kind, ajv.compile(schema)];
}));

for (const [kind, path] of files) {
  test(`accepts ${path} under the v1 schema`, () => {
    const validate = validators[kind];
    const valid = validate(readJson(fixtureRoot, path));
    assert.equal(valid, true, ajv.errorsText(validate.errors));
  });
}

const invalidCases = [
  ["unknown command type", "episode", (data) => { data.commands[0].type = "wait"; }, "/commands/0/type", "const"],
  ["missing message text", "episode", (data) => { delete data.commands[0].text; }, "/commands/0", "required"],
  ["string delay", "episode", (data) => { data.commands[0].delay_ms = "600"; }, "/commands/0/delay_ms", "type"],
  ["fractional delay", "episode", (data) => { data.commands[0].delay_ms = 0.5; }, "/commands/0/delay_ms", "type"],
  ["negative delay", "episode", (data) => { data.commands[0].delay_ms = -1; }, "/commands/0/delay_ms", "minimum"],
  ["unsupported format version", "game", (data) => { data.format_version = 2; }, "/format_version", "const"],
  ["absolute file path", "game", (data) => { data.files.characters = "/characters.json"; }, "/files/characters", "pattern"],
  ["remote file URL", "game", (data) => { data.files.characters = "https://example.org/characters.json"; }, "/files/characters", "pattern"],
  ["uppercase character ID", "characters", (data) => { data[0].id = "Player"; }, "/0/id", "pattern"],
  ["extra chat field", "chats", (data) => { data[0].visible = true; }, "/0", "additionalProperties"],
];

for (const [label, kind, change, instancePath, keyword] of invalidCases) {
  test(`rejects ${label}`, () => {
    const [, path] = files.find(([fileKind]) => fileKind === kind);
    const data = readJson(fixtureRoot, path);
    change(data);

    const validate = validators[kind];
    assert.equal(validate(data), false);
    assert.ok(
      validate.errors.some((error) => error.instancePath === instancePath && error.keyword === keyword),
      ajv.errorsText(validate.errors),
    );
  });
}
