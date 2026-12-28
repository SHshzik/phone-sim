/// <reference types="vite/client" />

declare module "virtual:phonesim-media" {
  const urls: ReadonlyMap<string, string>;
  export default urls;
}

declare module "virtual:phonesim-files" {
  const files: ReadonlyMap<string, string>;
  export default files;
}
