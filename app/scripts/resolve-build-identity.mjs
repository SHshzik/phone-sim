import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateManifest } from "../src/game-v1-validators.js";
import { isGamePackageFolder, selectGamePackageFolder } from "./game-package-selection.mjs";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const idEscapes = { z: "zz", "-": "z0", _: "z1" };

async function readManifest(path) {
  // The bundler excludes symlinked files and package directories.
  const entry = await lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (entry?.isFile()) return JSON.parse(await readFile(path, "utf8"));
}

export async function resolveBuildIdentity(packageSelection, root = appRoot) {
  const packageFolder = selectGamePackageFolder(packageSelection);
  const packageDir = join(root, packageFolder);
  const manifestPath = join(packageDir, "game.json");
  let manifest;
  try {
    if (!(await lstat(packageDir)).isDirectory()) throw new Error("Ожидался обычный каталог пакета.");
    manifest = await readManifest(manifestPath);
    if (manifest === undefined) throw new Error("Ожидался обычный файл game.json.");
  } catch (error) {
    throw new Error(`${manifestPath}: ${error.message}`, { cause: error });
  }

  if (!validateManifest(manifest)) {
    const errors = validateManifest.errors.map(({ instancePath, message }) => `${instancePath || "/"} ${message}`);
    throw new Error(`${manifestPath}: ${errors.join(", ")}`);
  }
  const { id: gameId, title } = manifest;
  if (!title.trim() || /[/\\:*?"<>|\u0000-\u001f\u007f]/.test(title)) {
    throw new Error(`${manifestPath}: title должен быть непустым названием для Tauri productName.`);
  }

  // Escaping z reserves it as an unambiguous prefix for every escape.
  const identifier = "dev.phonesim.game." + gameId.replace(/[z_-]/g, (char) => idEscapes[char]);
  // The identifier also serves as a single Fedora app data directory name.
  if (identifier.length > 255) {
    throw new Error(`${manifestPath}: идентификатор приложения из поля id превышает 255 байт.`);
  }

  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === packageFolder || !isGamePackageFolder(entry.name)) continue;
    const otherPath = join(root, entry.name, "game.json");
    const other = await readManifest(otherPath).catch((error) => {
      if (!(error instanceof SyntaxError)) throw error;
    });
    if (other?.id === gameId) {
      throw new Error(`${manifestPath}: id "${gameId}" уже используется в ${otherPath}.`);
    }
  }

  return { packageFolder, gameId, identifier, title };
}

if (import.meta.main) {
  try {
    const identity = await resolveBuildIdentity(process.env.PHONESIM_PACKAGE);
    console.log(JSON.stringify(identity, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
