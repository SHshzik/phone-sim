import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBuildIdentity } from "./resolve-build-identity.mjs";

const appRoot = fileURLToPath(new URL("../", import.meta.url));

function runTauri(args, options = {}) {
  const result = spawnSync("npm", ["run", "tauri", "--", ...args], {
    cwd: appRoot, stdio: "inherit", ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Tauri ${args[0]} завершился с ошибкой (${result.signal ?? result.status}).`);
  }
}

export async function assertSquarePngHeader(path) {
  const file = await open(path, "r");
  const header = Buffer.alloc(24);
  try {
    const { bytesRead } = await file.read(header);
    if (bytesRead !== header.length || header.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
        header.readUInt32BE(8) !== 13 || header.toString("ascii", 12, 16) !== "IHDR" ||
        header.readUInt32BE(16) === 0 || header.readUInt32BE(16) !== header.readUInt32BE(20)) {
      throw new Error("Ожидался квадратный PNG.");
    }
  } finally {
    await file.close();
  }
}

export function appImageConfig({ identifier, title }, windows) {
  // Tauri uses productName as a path component, with version and extension appended.
  const fileStem = identifier.length <= 200
    ? identifier
    : "dev.phonesim.bundle." + createHash("sha256").update(identifier).digest("hex");
  return {
    identifier,
    productName: fileStem,
    mainBinaryName: fileStem,
    app: { windows: windows.map((window) =>
      (window.label ?? "main") === "main" ? { ...window, title } : window) },
    bundle: {
      // Handlebars renders this value literally in the desktop entry's Name field.
      longDescription: title.replace(/^ +| +$/g, (spaces) => "\\s".repeat(spaces.length)),
      linux: { deb: { desktopTemplate: "appimage.desktop" } },
    },
  };
}

if (import.meta.main) {
  let tempDir;
  try {
    const identity = await resolveBuildIdentity(process.env.PHONESIM_PACKAGE);
    const { packageFolder } = identity;
    const baseConfig = JSON.parse(await readFile(join(appRoot, "src-tauri", "tauri.conf.json"), "utf8"));
    const config = appImageConfig(identity, baseConfig.app.windows);

    const icon = join(appRoot, packageFolder, "app-icon.png");
    const entry = await lstat(icon).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (entry) {
      try {
        if (!entry.isFile()) throw new Error("Ожидался обычный файл PNG.");
        await assertSquarePngHeader(icon);
        tempDir = await mkdtemp(join(tmpdir(), "phonesim-appimage-icon-"));
        // Tauri decodes the PNG and generates standard Linux icon sizes.
        runTauri(["icon", icon, "--output", tempDir, "--png", "32,128,256"]);
        config.bundle.icon = [32, 128, 256].map((size) => join(tempDir, `${size}x${size}.png`));
      } catch (error) {
        throw new Error(`${icon}: ${error.message}`, { cause: error });
      }
    }
    runTauri(["build", "--bundles", "appimage", "--ci", "--config", JSON.stringify(config), "--", "--locked"], {
      env: { ...process.env, PHONESIM_PACKAGE: packageFolder },
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}
