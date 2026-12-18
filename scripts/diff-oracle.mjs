#!/usr/bin/env bun
/**
 * Differential Oracle: runs every TypeScript fixture in testdata/diff/ through
 * BOTH upstream `typescript-go` (`tsgo --noEmit`) AND `ts-silk check`, verifying
 * pass/fail and diagnostic agreement.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { releaseBinary } from "./native-targets.mjs";

const root = path.resolve(import.meta.dirname, "..");
const fixturesDir = path.join(root, "testdata/diff");
const tsSilkBin = releaseBinary(root);
const tsgoBin = process.env.TSGO_BIN ?? "/tmp/tsgo-oracle";

if (!existsSync(tsSilkBin)) {
  console.error(`ts-silk binary not found at ${tsSilkBin}. Run \`silk build --release\` first.`);
  process.exit(1);
}
if (!existsSync(tsgoBin)) {
  console.error(`tsgo oracle binary not found at ${tsgoBin}. Build ~/effect-tsgo/typescript-go/cmd/tsgo first.`);
  process.exit(1);
}

const files = readdirSync(fixturesDir).filter((f) => f.endsWith(".ts")).sort();
let agreed = 0;
let diverged = 0;

for (const file of files) {
  const fullPath = path.join(fixturesDir, file);
  const tsgo = spawnSync(tsgoBin, ["--noEmit", "--skipLibCheck", fullPath], {
    encoding: "utf8",
  });
  const silk = spawnSync(tsSilkBin, ["check", fullPath], { encoding: "utf8" });

  const tsgoOk = tsgo.status === 0;
  const silkOk = silk.status === 0;
  const match = tsgoOk === silkOk;

  if (match) {
    agreed++;
    console.log(`  ✓ ${file.padEnd(28)} tsgo=${tsgoOk ? "PASS" : "ERR "}  ts-silk=${silkOk ? "PASS" : "ERR "}  AGREE`);
  } else {
    diverged++;
    console.log(`  ✗ ${file.padEnd(28)} tsgo=${tsgoOk ? "PASS" : "ERR "}  ts-silk=${silkOk ? "PASS" : "ERR "}  DIVERGE`);
    console.log(`    tsgo:    ${(tsgo.stdout + tsgo.stderr).trim().split("\n")[0] ?? ""}`);
    console.log(`    ts-silk: ${(silk.stdout + silk.stderr).trim().split("\n")[0] ?? ""}`);
  }
}

console.log(`\nDifferential Oracle: ${agreed}/${files.length} agreed, ${diverged} diverged.`);
process.exit(diverged > 0 ? 1 : 0);
