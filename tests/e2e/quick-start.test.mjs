import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "../..");
const readme = readFileSync(join(root, "README.md"), "utf8");
const body = readme.split("## Quick Start\n")[1].split("```sh\n")[1].split("\n```")[0];
const commands = body.trim().split("\n");

test("README quick start produces working Wasm modules and runnable JavaScript", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ts-silk-guide-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Parse only the documented CLI grammar. Never evaluate Markdown as shell code.
  function invoke(line) {
    const match = /^ts-silk (aot|check|emit) ((?:[a-zA-Z0-9_-]+\/)+[\w-]+\.(?:ts|vibe))(?: -o ([\w-]+\.(?:wasm|m?js)))?$/.exec(line);
    assert.ok(match, line);
    const [, command, file, out] = match;
    const args = [join(root, "bin/ts-silk.mjs"), command, join(root, file)];
    if (out) args.push("-o", out);
    return execFileSync(process.execPath, args, { cwd: dir, encoding: "utf8", timeout: 30000 });
  }
  assert.equal(commands.length, 5);
  const results = commands.map(invoke);
  assert.equal(results[2].trim(), "ts-silk check: 0 errors");
  assert.equal(results[4], "");
  assert.equal(readFileSync(join(dir, "example.mjs"), "utf8"), results[3]);
  const emitted = await import(pathToFileURL(join(dir, "example.mjs")));
  assert.equal(emitted.greet("reader"), "hello reader");
  for (const [file, name, arg, expected] of [
    ["pricing.wasm", "safeTotal", 100n, 115n],
    ["fib.wasm", "fib", 10n, 55n],
  ]) {
    const module = new WebAssembly.Module(readFileSync(join(dir, file)));
    const api = new WebAssembly.Instance(module).exports;
    assert.equal(api[name](arg), expected);
    assert.equal(api.__ts_silk_err_tag(), 0);
    assert.equal(api.__ts_silk_scope_depth(), 0);
  }
});
