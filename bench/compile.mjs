import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { releaseBinary } from "../scripts/native-targets.mjs";

const root = path.resolve(import.meta.dirname, "..");
const compiler = releaseBinary(root);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fixtures = [
  ["examples/effect-pricing/pricing.ts", (wasm) => {
    assert.equal(wasm.computeTotal(200n), 230n);
    assert.equal(wasm.safeTotal(-5n), 0n);
    assert.equal(wasm.priceOrDefault(404n), -404n);
  }],
  ["examples/vibelang-fib/fib.vibe", (wasm) => {
    assert.equal(wasm.withScale(10n, 5n), 275n);
    assert.equal(wasm.safeFib(-2n), -1n);
    assert.equal(wasm.safeFib(95n), -95n);
  }],
];

function measure(directory, input, check) {
  const source = path.join(root, input);
  function run(index) {
    // A fresh destination prevents an earlier successful build masking a missing write.
    const output = path.join(directory, `${index}.wasm`);
    const before = performance.now();
    execFileSync(compiler, ["aot", source, "-o", output], { timeout: 30_000 });
    const ms = performance.now() - before;
    const bytes = readFileSync(output);
    const module = new WebAssembly.Module(bytes);
    for (const section of WebAssembly.Module.customSections(module, "ts-silk.diagnostics")) {
      assert.equal(new TextDecoder().decode(section).trim(), "", input);
    }
    const { exports } = new WebAssembly.Instance(module);
    check(exports);
    assert.equal(exports.__ts_silk_err_tag(), 0);
    assert.equal(exports.__ts_silk_scope_depth(), 0);
    return { ms, size: bytes.length, sha256: digest(bytes) };
  }
  const first = run(0);
  const warmups = 3;
  const samplesMs = [];
  for (let i = 1; i <= warmups + 21; i++) {
    const result = run(i);
    assert.equal(result.sha256, first.sha256, input);
    if (i > warmups) samplesMs.push(result.ms);
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  return {
    input, inputSha256: digest(readFileSync(source)), wasmBytes: first.size, outputSha256: first.sha256,
    firstMs: first.ms, warmups, medianMs: sorted[10], p95Ms: sorted[19], samplesMs,
  };
}

const directory = mkdtempSync(path.join(tmpdir(), "ts-silk-bench-"));
try {
  console.log(JSON.stringify({
    benchmark: "ts-silk/aot", bun: Bun.version, platform: process.platform, arch: process.arch,
    compilerSha256: digest(readFileSync(compiler)),
    cases: fixtures.map(([input, check]) => measure(directory, input, check)),
  }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
