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
