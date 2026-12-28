import files from "virtual:phonesim-files";
import mediaUrls from "virtual:phonesim-media";
import { prepareGameMedia, type GameMediaSource } from "../game-media.ts";
import { loadValidatedGamePackage } from "../game-package-validation.ts";
import type { GamePackageSource } from "../game-package.ts";

export const bundledGameSource: GamePackageSource = {
  async readText(path) {
    const file = files.get(path);
    if (file === undefined) {
      throw new Error(`Файл «${path}» отсутствует во встроенном пакете.`);
    }
    return file;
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
