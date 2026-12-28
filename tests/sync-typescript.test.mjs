import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

function compare(status, body) {
  const root = mkdtempSync(path.join(tmpdir(), "ts-silk-sync-"));
  try {
    const script = "scripts/sync-typescript.mjs";
    mkdirSync(path.join(root, "scripts"));
    copyFileSync(path.resolve(import.meta.dirname, "..", script), path.join(root, script));
    writeFileSync(path.join(root, "UPSTREAM_TSGO_COMMIT"), "pinned\n");
    const report = path.join(root, ".ts-sync-plan.json");
    writeFileSync(report, "previous report");
    writeFileSync(path.join(root, "mock.mjs"),
      `globalThis.fetch = async () => Response.json(${JSON.stringify(body)}, { status: ${status} });`);
    const result = spawnSync(process.execPath, ["--preload", "./mock.mjs", script, "--write"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, TSGO_REPO: path.join(root, "missing") },
    });
    return { ...result, report: readFileSync(report, "utf8") };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a failed upstream comparison leaves the previous report untouched", () => {
  const result = compare(503, { message: "unavailable" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("503");
  expect(result.stdout).toBe("");
  expect(result.report).toBe("previous report");
});

test("a response without a commit list cannot certify a clean sync", () => {
  const result = compare(200, {});
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.report).toBe("previous report");
});

test("an identical comparison prints and saves the clean plan", () => {
  const result = compare(200, { status: "identical", commits: [], files: [] });
  expect(result.status).toBe(0);
  expect(result.report).toBe(result.stdout);
  expect(JSON.parse(result.stdout)).toMatchObject({ inSync: true, headSha: "pinned", commitCount: 0 });
});
