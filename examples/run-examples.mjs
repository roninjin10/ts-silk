#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import assert from "node:assert/strict";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const bin = path.join(root, "build/aarch64-apple-darwin/release/ts-silk");

function compileAndLoad(inputRel, wasmRel) {
  const input = path.join(root, inputRel);
  const out = path.join(root, wasmRel);
  execFileSync(bin, ["aot", input, "-o", out], { stdio: "inherit" });
  const bytes = readFileSync(out);
  const { instance } = new WebAssembly.Instance(new WebAssembly.Module(bytes))
    ? { instance: new WebAssembly.Instance(new WebAssembly.Module(bytes)) }
    : {};
  return { exports: instance.exports, size: statSync(out).size };
}

console.log("=== 1. Effect.ts Pricing Pipeline -> WebAssembly ===");
const pricing = compileAndLoad(
  "examples/effect-pricing/pricing.ts",
  "examples/effect-pricing/pricing.wasm",
);
const p = pricing.exports;

// Happy path: 200 + 15% tax = 230
assert.equal(p.computeTotal(200n), 230n);
assert.equal(p.__ts_silk_err_tag(), 0);

// Typed failure: price < 0 -> Effect.fail(400)
assert.equal(p.computeTotal(-5n), 0n);
assert.equal(p.__ts_silk_err_tag(), 1);
assert.equal(p.__ts_silk_err_val(), 400n);

// Effect.catchAll recovery
assert.equal(p.safeTotal(-5n), 0n);
assert.equal(p.__ts_silk_err_tag(), 0);
assert.equal(p.safeTotal(100n), 115n);

// Effect.provideService override + automatic restore of TaxRate = 15
assert.equal(p.customTaxTotal(200n, 25n), 250n);
assert.equal(p.computeTotal(200n), 230n);

// Effect.scoped deterministic depth cleanup
assert.equal(p.scopedCompute(100n), 115n);
assert.equal(p.__ts_silk_scope_depth(), 0);

// Recursive Effect.gen chain: 15 + (1+2+...+20) = 225
assert.equal(p.deepChain(20n), 225n);
assert.equal(p.__ts_silk_err_tag(), 0);

console.log(`  ✓ pricing.wasm (${pricing.size} bytes): all 10 Effect.ts assertions passed!`);

console.log("\n=== 2. VibeLang Scaled Fib -> WebAssembly ===");
const vib = compileAndLoad(
  "examples/vibelang-fib/fib.vibe",
  "examples/vibelang-fib/fib.wasm",
);
const v = vib.exports;
assert.equal(v.fib(10n), 55n);
assert.equal(v.scaledFib(10n), 165n);
assert.equal(v.__ts_silk_err_tag(), 0);
assert.equal(v.scaledFib(-1n), 0n);
assert.equal(v.__ts_silk_err_tag(), 1);
assert.equal(v.__ts_silk_err_val(), 422n);
console.log(`  ✓ fib.wasm (${vib.size} bytes): all 6 VibeLang assertions passed!`);

// Micro-benchmark: 1,000,000 invocations of Effect.gen computeTotal & deepChain(20)
const N = 1_000_000;
let acc = 0n;
const t0 = performance.now();
for (let i = 0; i < N; i++) {
  acc += p.computeTotal(BigInt(100 + (i & 63)));
}
const dt1 = performance.now() - t0;

const t1 = performance.now();
for (let i = 0; i < N; i++) {
  acc += p.deepChain(20n);
}
const dt2 = performance.now() - t1;

console.log(`\n=== 3. AOT WebAssembly Benchmarks (${N.toLocaleString()} ops, checksum=${acc}) ===`);
console.log(`  computeTotal (Effect.gen + Service + Succeed): ${((dt1 * 1e6) / N).toFixed(1)} ns/op`);
console.log(`  deepChain(20) (20-deep recursive Effect.gen):  ${((dt2 * 1e6) / N).toFixed(1)} ns/op`);
