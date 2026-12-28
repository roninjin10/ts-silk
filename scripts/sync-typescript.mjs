#!/usr/bin/env bun
/**
 * Upstream TypeScript (`microsoft/typescript-go`) sync & rebase inspector.
 * Reads `UPSTREAM_TSGO_COMMIT`, inspects commits since that SHA, maps touched Go
 * packages to `ts-silk` Silk modules, and emits a structured sync plan.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const pinnedFile = path.join(root, "UPSTREAM_TSGO_COMMIT");
const pinnedSha = readFileSync(pinnedFile, "utf8").trim();

const PACKAGE_MAP = {
  "internal/stringutil": "src/stringutil/util.silk",
  "internal/core": "src/core/core.silk",
  "internal/tspath": "src/tspath/path.silk",
  "internal/jsnum": "src/jsnum/jsnum.silk",
  "internal/ast": "src/ast/",
  "internal/scanner": "src/scanner/scanner.silk",
  "internal/parser": "src/parser/parser.silk",
  "internal/binder": "src/binder/binder.silk",
  "internal/checker": "src/checker/checker.silk",
  "internal/printer": "src/printer/emitter.silk",
};

const localTsgo = process.env.TSGO_REPO ?? path.join(process.env.HOME ?? "", "effect-tsgo/typescript-go");
const writeReport = process.argv.includes("--write");

function git(args) {
  return execFileSync("git", ["-C", localTsgo, ...args], { encoding: "utf8" }).trim();
}

let headSha = pinnedSha;
let commits = [];
let touchedFiles = [];

if (existsSync(path.join(localTsgo, ".git"))) {
  headSha = git(["rev-parse", "HEAD"]);
  if (headSha !== pinnedSha) {
    const logRaw = git(["log", "--pretty=format:%H\t%ad\t%s", "--date=short", `${pinnedSha}..${headSha}`]);
    commits = logRaw
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, date, subject] = line.split("\t");
        return { sha, date, subject };
      });
    const diffRaw = git(["diff", "--name-only", `${pinnedSha}..${headSha}`]);
    touchedFiles = diffRaw.split("\n").filter(Boolean);
  }
} else {
  // Fallback: query GitHub API for microsoft/typescript-go main
  const resp = await fetch(
    `https://api.github.com/repos/microsoft/typescript-go/compare/${pinnedSha}...main`,
    { headers: { "User-Agent": "ts-silk-sync" } },
  );
  if (!resp.ok) {
    throw new Error(`Failed to compare typescript-go ${pinnedSha}...main (HTTP ${resp.status})`);
  }
  const data = await resp.json();
  if (!Array.isArray(data?.commits)) {
    throw new Error("Invalid typescript-go comparison response: missing commit list");
  }
  headSha = data.commits.at(-1)?.sha ?? pinnedSha;
  commits = data.commits.map((c) => ({
    sha: c.sha,
    date: (c.commit?.author?.date ?? "").slice(0, 10),
    subject: (c.commit?.message ?? "").split("\n")[0],
  }));
  touchedFiles = (data.files ?? []).map((f) => f.filename);
}

const affectedModules = new Map();
for (const file of touchedFiles) {
  for (const [goPrefix, silkTarget] of Object.entries(PACKAGE_MAP)) {
    if (file.startsWith(goPrefix + "/")) {
      if (!affectedModules.has(silkTarget)) affectedModules.set(silkTarget, []);
      affectedModules.get(silkTarget).push(file);
    }
  }
}

const plan = {
  pinnedSha,
  headSha,
  inSync: commits.length === 0,
  commitCount: commits.length,
  commits: commits.slice(0, 50),
  affectedSilkModules: Object.fromEntries(affectedModules),
};

if (writeReport) {
  writeFileSync(path.join(root, ".ts-sync-plan.json"), JSON.stringify(plan, null, 2) + "\n");
}

console.log(JSON.stringify(plan, null, 2));
