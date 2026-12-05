#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const PLATFORM_MAP = {
  "darwin-arm64": { pkg: "@ts-silk/darwin-arm64", triple: "aarch64-apple-darwin", exe: "ts-silk" },
  "darwin-x64": { pkg: "@ts-silk/darwin-x64", triple: "x86_64-apple-darwin", exe: "ts-silk" },
  "linux-arm64": { pkg: "@ts-silk/linux-arm64", triple: "aarch64-unknown-linux-gnu", exe: "ts-silk" },
  "linux-x64": { pkg: "@ts-silk/linux-x64", triple: "x86_64-unknown-linux-gnu", exe: "ts-silk" },
  "win32-x64": { pkg: "@ts-silk/win32-x64", triple: "x86_64-pc-windows-msvc", exe: "ts-silk.exe" },
};

function resolveBinary() {
  if (process.env.TS_SILK_BIN && existsSync(process.env.TS_SILK_BIN)) {
    return process.env.TS_SILK_BIN;
  }
  const key = `${process.platform}-${process.arch}`;
  const entry = PLATFORM_MAP[key];
  if (!entry) {
    console.error(`ts-silk: unsupported platform ${key}`);
    process.exit(1);
  }
  // 1. Check local build (dev / monorepo)
  const localRelease = path.join(root, "build", entry.triple, "release", entry.exe);
  if (existsSync(localRelease)) return localRelease;
  const localDev = path.join(root, "build", entry.triple, "dev", entry.exe);
  if (existsSync(localDev)) return localDev;

  // 2. Resolve optional platform binary package installed via npm/bun/pnpm
  try {
    return require.resolve(`${entry.pkg}/bin/${entry.exe}`);
  } catch {
    console.error(
      `ts-silk: prebuilt binary package ${entry.pkg} not found.\n` +
        `Reinstall with optional dependencies enabled, or build locally via \`silk build --release\`.`,
    );
    process.exit(1);
  }
}

const binPath = resolveBinary();
const res = spawnSync(binPath, process.argv.slice(2), { stdio: "inherit" });
if (res.error) {
  console.error(`ts-silk: failed to execute ${binPath}: ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 1);
