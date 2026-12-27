import mediaUrls from "virtual:phonesim-media";
import { prepareGameMedia, type GameMediaSource } from "../game-media.ts";
import { loadValidatedGamePackage } from "../game-package-validation.ts";
import type { GamePackageSource } from "../game-package.ts";

const files = import.meta.glob<string>("/game/**/*.json", {
  eager: true,
  query: "?raw",
  import: "default",
});

export const bundledGameSource: GamePackageSource = {
  async readText(path) {
    const file = `/game/${path}`;
    if (!Object.prototype.hasOwnProperty.call(files, file)) {
      throw new Error(`Файл «${path}» отсутствует во встроенном пакете.`);
    }
    return files[file];
  },
};

const bundledMediaSource: GameMediaSource = {
  find(path) {
    const url = mediaUrls.get(path);
    if (!url) return undefined;
    return {
      url,
      async readBytes() {
        const response = await fetch(url, { mode: "same-origin", redirect: "error" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return new Uint8Array(await response.arrayBuffer());
      },
    };
  },
};

export async function loadBundledGame() {
  const game = await loadValidatedGamePackage(bundledGameSource);
  const media = await prepareGameMedia(game, bundledMediaSource);
  return { game, media };
}
