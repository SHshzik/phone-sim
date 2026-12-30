import { spawnSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBuildIdentity } from "./resolve-build-identity.mjs";

const appRoot = fileURLToPath(new URL("../", import.meta.url));

export async function prepareAndroidResources(resDir, packageDir, title) {
  // Android quotes preserve whitespace and apostrophes after XML parsing.
  const label = title.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const values = join(resDir, "values");
  await mkdir(values, { recursive: true });
  await writeFile(join(values, "strings.xml"), `<resources>
    <string name="app_name" formatted="false">"${label}"</string>
    <string name="main_activity_title">@string/app_name</string>
</resources>
`);

  const icon = join(packageDir, "app-icon.png");
  const entry = await lstat(icon).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!entry) return;
  if (!entry.isFile()) throw new Error(`${icon}: ожидался обычный файл PNG.`);

  const drawables = join(resDir, "drawable-nodpi");
  await mkdir(drawables);
  await copyFile(icon, join(drawables, "phonesim_game_icon.png"));
}

if (import.meta.main) {
  try {
    const identity = await resolveBuildIdentity(process.env.PHONESIM_PACKAGE);
    const resDir = await mkdtemp(join(tmpdir(), "phonesim-android-res-"));
    try {
      await prepareAndroidResources(resDir, join(appRoot, identity.packageFolder), identity.title);
      const build = spawnSync("npm", ["run", "tauri", "--", "android", "build", "--apk", "--debug", "--target", "aarch64", "--ci"], {
        cwd: appRoot,
        stdio: "inherit",
        env: {
          ...process.env,
          PHONESIM_PACKAGE: identity.packageFolder,
          PHONESIM_ANDROID_APPLICATION_ID: identity.identifier,
          PHONESIM_ANDROID_RES_DIR: resDir,
        },
      });
      if (build.error) throw build.error;
      if (build.signal) throw new Error(`Сборка Android прервана сигналом ${build.signal}.`);
      process.exitCode = build.status;
    } finally {
      await rm(resDir, { recursive: true, force: true });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
