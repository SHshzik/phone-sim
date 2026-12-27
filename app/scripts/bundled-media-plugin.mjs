import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

const moduleId = "virtual:phonesim-media";
const resolvedId = "\0" + moduleId;
const imageExtension = /\.(png|jpe?g|webp|gif)$/i;
const reservedPathChars = /[:\\?#%\u0000-\u001f\u007f]/;

async function* mediaPaths(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (reservedPathChars.test(entry.name)) continue;
    const relative = prefix + entry.name;
    // Dirent checks skip symlinked files and subdirectories.
    if (entry.isDirectory()) yield* mediaPaths(join(directory, entry.name), relative + "/");
    else if (entry.isFile() && imageExtension.test(entry.name)) yield relative;
  }
}

export function bundledMediaPlugin() {
  let gameDir;
  return {
    name: "phonesim-bundled-media",
    configResolved(config) {
      gameDir = join(config.root, "game");
    },
    resolveId(id) {
      if (id === moduleId) return resolvedId;
    },
    async load(id) {
      if (id !== resolvedId) return;
      const game = await lstat(gameDir).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      const paths = [];
      if (game?.isDirectory()) {
        for await (const path of mediaPaths(gameDir)) paths.push(path);
      }
      paths.sort();

      const imports = paths.map((path, i) =>
        `import asset${i} from ${JSON.stringify(`/game/${path}?url&no-inline`)};`);
      const entries = paths.map((path, i) => `[${JSON.stringify(path)}, asset${i}]`);
      return `${imports.join("\n")}\nexport default new Map([${entries.join(",\n")}]);`;
    },
  };
}
