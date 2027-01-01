import { build } from "vite";
import react from "@vitejs/plugin-react";
import { mkdtemp, readFile, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
const temp = await mkdtemp(join(tmpdir(),"phonesim-map-"));
try {
  await build({configFile:false,define:{"process.env.NODE_ENV":JSON.stringify("production")},plugins:[react()],build:{outDir:temp,emptyOutDir:true,lib:{entry:resolve("src/author-map.tsx"),name:"PhoneSimAuthorMap",formats:["iife"],fileName:()=> "map.js",cssFileName:"map"}}});
  const js=(await readFile(join(temp,"map.js"),"utf8")).replace(/<\/script/gi,"<\\/script");
  const css=(await readFile(join(temp,"map.css"),"utf8")).replace(/<\/style/gi,"<\\/style");
  await mkdir("dist-author-map",{recursive:true});
  await writeFile("dist-author-map/PhoneSim-author-map.html",`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PhoneSim — карта сценария</title><style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`);
  console.log("dist-author-map/PhoneSim-author-map.html");
} finally { await rm(temp,{recursive:true,force:true}); }
