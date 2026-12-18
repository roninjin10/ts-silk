#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const version = pkg.version;

const TARGETS = [
  { os: "darwin", cpu: "arm64", triple: "aarch64-apple-darwin", exe: "ts-silk" },
  { os: "darwin", cpu: "x64", triple: "x86_64-apple-darwin", exe: "ts-silk" },
  { os: "linux", cpu: "arm64", triple: "aarch64-unknown-linux-gnu", exe: "ts-silk" },
  { os: "linux", cpu: "x64", triple: "x86_64-unknown-linux-gnu", exe: "ts-silk" },
  { os: "win32", cpu: "x64", triple: "x86_64-pc-windows-msvc", exe: "ts-silk.exe" },
];

const allTargets = process.argv.includes("--all");
const selected = allTargets
  ? TARGETS
  : TARGETS.filter((t) => t.os === process.platform && t.cpu === process.arch);

const outBase = path.join(root, "dist/npm");
mkdirSync(outBase, { recursive: true });

for (const t of selected) {
  const pkgDir = path.join(outBase, `${t.os}-${t.cpu}`);
  const binDir = path.join(pkgDir, "bin");
  mkdirSync(binDir, { recursive: true });

  console.log(`Building ts-silk for ${t.triple}...`);
  execFileSync("silk", ["build", "--release", "--target", t.triple], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, PATH: `${process.env.HOME}/.silk/bin:${process.env.PATH}` },
  });

  const built = path.join(root, "build", t.triple, "release", t.exe);
  if (!existsSync(built)) {
    throw new Error(`Expected release binary at ${built}`);
  }
  const dest = path.join(binDir, t.exe);
  copyFileSync(built, dest);
  if (t.os !== "win32") chmodSync(dest, 0o755);

  const platformPkg = {
    name: `@ts-silk/${t.os}-${t.cpu}`,
    version,
    description: `Prebuilt ts-silk native binary for ${t.os}-${t.cpu}`,
    license: "MIT",
    repository: pkg.repository,
    os: [t.os],
    cpu: [t.cpu],
    files: ["bin/"],
  };
  writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify(platformPkg, null, 2) + "\n");
  console.log(`  ✓ Staged ${platformPkg.name}@${version} -> ${pkgDir}`);
}
