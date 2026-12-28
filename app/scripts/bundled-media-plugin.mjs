import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

const mediaId = "virtual:phonesim-media";
const filesId = "virtual:phonesim-files";
const imageExtension = /\.(png|jpe?g|webp|gif)$/i;
const reservedPathChars = /[:\\?#%\u0000-\u001f\u007f]/;

async function* packagePaths(directory, extension, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (reservedPathChars.test(entry.name)) continue;
    const relative = prefix + entry.name;
    // Dirent checks skip symlinked files and subdirectories.
    if (entry.isDirectory()) yield* packagePaths(join(directory, entry.name), extension, relative + "/");
    else if (entry.isFile() && extension.test(entry.name)) yield relative;
  }
}

export function bundledMediaPlugin(gameFolder = "game") {
  if (!/^[a-z][a-z0-9_-]*$/.test(gameFolder)) {
    throw new Error("PHONESIM_PACKAGE должен содержать имя каталога пакета в app/.");
  }
  let gameDir;
  return {
    name: "phonesim-bundled-media",
    configResolved(config) {
      gameDir = join(config.root, gameFolder);
    },
    resolveId(id) {
      if (id === mediaId || id === filesId) return "\0" + id;
    },
    async load(id) {
      const media = id === "\0" + mediaId;
      if (!media && id !== "\0" + filesId) return;
      const extension = media ? imageExtension : /\.json$/;
      const query = media ? "?url&no-inline" : "?raw";
      const game = await lstat(gameDir).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      const paths = [];
      if (game?.isDirectory()) {
        for await (const path of packagePaths(gameDir, extension)) paths.push(path);
      }
      paths.sort();

      const imports = paths.map((path, i) =>
        `import asset${i} from ${JSON.stringify(`/${gameFolder}/${path}${query}`)};`);
      const entries = paths.map((path, i) => `[${JSON.stringify(path)}, asset${i}]`);
      return `${imports.join("\n")}\nexport default new Map([${entries.join(",\n")}]);`;
    },
  };
}
