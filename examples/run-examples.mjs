#!/usr/bin/env bun
// Compiles the Effect.ts and VibeLang examples to WebAssembly with `ts-silk aot`, runs them, and
// asserts every result. The benchmark checksums are verified against plain-JavaScript references.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { releaseBinary } from "../scripts/native-targets.mjs";
import { cases as reviewCases2 } from "./effect-edge-cases/review-cases.mjs";

const root = path.resolve(import.meta.dirname, "..");
const bin = releaseBinary(root);

let assertions = 0;
function eq(actual, expected, label) {
  assertions++;
  assert.equal(actual, expected, label);
}

function compileAndLoad(inputRel, wasmRel) {
  const input = path.join(root, inputRel);
  const out = path.join(root, wasmRel);
  execFileSync(bin, ["aot", input, "-o", out], { stdio: "inherit" });
  const bytes = readFileSync(out);
  const module = new WebAssembly.Module(bytes);

  // The compiler records every construct it could not lower in a custom section.
  const diagnostics = WebAssembly.Module.customSections(module, "ts-silk.diagnostics")
    .map((buf) => new TextDecoder().decode(buf).trim())
    .filter(Boolean);
  eq(diagnostics.length, 0, `compile diagnostics for ${inputRel}:\n${diagnostics.join("\n")}`);

  const sections = new Set();
  for (let pos = 8; pos < bytes.length; ) {
    const id = bytes[pos++];
    let size = 0;
    for (let shift = 0; ; shift += 7) {
      const b = bytes[pos++];
      size |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
    }
    sections.add(id);
    pos += size;
  }

  const exports = new WebAssembly.Instance(module).exports;
  const view = () => new DataView(exports.memory.buffer);
  const rt = {
    exports,
    sections,
    initialPages: exports.memory.buffer.byteLength / 65536,
    size: statSync(out).size,
    i64: (ptr, field = 0) => view().getBigInt64(Number(ptr) + field * 8, true),
    string(ptr) {
      const p = Number(ptr);
      const len = view().getUint32(p, true);
      return new TextDecoder().decode(new Uint8Array(exports.memory.buffer, p + 4, len));
    },
    tags: {},
    services: [],
  };
  for (let id = 1; id <= exports.__ts_silk_err_tag_count(); id++) {
    rt.tags[rt.string(exports.__ts_silk_err_tag_name(id))] = id;
  }
  for (let slot = 0; slot < exports.__ts_silk_service_count(); slot++) {
    rt.services.push(rt.string(exports.__ts_silk_service_name(slot)));
  }
  // A call that ends in a typed failure: returns [tag, payload].
  rt.failure = (fn, ...args) => {
    fn(...args);
    return [exports.__ts_silk_err_tag(), exports.__ts_silk_err_val()];
  };
  // A call that must succeed.
  rt.ok = (fn, ...args) => {
    const value = fn(...args);
    eq(exports.__ts_silk_err_tag(), 0, "no pending failure");
    eq(exports.__ts_silk_scope_depth(), 0, "no pending finalizers");
    return value;
  };
  return rt;
}

// =================================================================================================
console.log("=== 1. Effect.ts Pricing Pipeline -> WebAssembly ===");
const pricing = compileAndLoad("examples/effect-pricing/pricing.ts", "examples/effect-pricing/pricing.wasm");
const p = pricing.exports;
const T = pricing.tags;
let before = assertions;

// --- Image: Type/Table/Memory/Global/Export/Element/Code/Data sections + static metadata
for (const id of [1, 3, 4, 5, 6, 7, 9, 10, 11]) eq(pricing.sections.has(id), true, `wasm section ${id}`);
eq(p.__ts_silk_heap_base(), 4096, "bump heap starts at offset 4096");
eq(p.__ts_silk_heap_ptr(), 4096, "$heap_ptr starts at the heap base");

// --- Closed-world ErrorTag registry: distinct integer ids 1..N in source order
assert.deepEqual(T, { NotFound: 1, Unauthorized: 2, Forbidden: 3, ValidationError: 4, Error: 5 });
assertions++;
assert.deepEqual(pricing.services, ["TaxRate", "Users", "Audit"]);
assertions++;
eq(p.__ts_silk_err_tag_name(0), 0, "tag 0 has no name");
eq(p.__ts_silk_err_tag_name(6), 0, "tag past N has no name");
console.log(`  ✓ image + registry: ${assertions - before} assertions (tags ${JSON.stringify(T)})`);
before = assertions;

// --- Effect.gen + service + typed failure + catchAll + provideService
eq(pricing.ok(p.computeTotal, 200n), 230n);
assert.deepEqual(pricing.failure(p.computeTotal, -5n), [T.Error, 400n]);
assertions++;
eq(pricing.ok(p.safeTotal, -5n), 0n);
eq(pricing.ok(p.safeTotal, 100n), 115n);
eq(pricing.ok(p.customTaxTotal, 200n, 25n), 250n);
eq(pricing.ok(p.computeTotal, 200n), 230n, "TaxRate restored after provideService");
pricing.failure(p.customTaxTotal, -1n, 99n);
eq(pricing.ok(p.computeTotal, 200n), 230n, "TaxRate restored after a failing provideService");
eq(pricing.ok(p.scopedCompute, 100n), 115n);
console.log(`  ✓ gen / fail / catchAll / provideService: ${assertions - before} assertions`);
before = assertions;

// --- catchTag: one tag handled, every other tag preserved
eq(pricing.ok(p.lookupPrice, 7n), 70n);
assert.deepEqual(pricing.failure(p.lookupPrice, 404n), [T.NotFound, 404n]);
assert.deepEqual(pricing.failure(p.lookupPrice, 401n), [T.Unauthorized, 401n]);
assertions += 2;
{
  const [tag, ptr] = pricing.failure(p.lookupPrice, 403n);
  eq(tag, T.Forbidden);
  eq(pricing.i64(ptr, 0), BigInt(T.Forbidden), "_tag field holds the tag id");
  eq(pricing.i64(ptr, 1), 403n, "code field at offset 8");
  eq(pricing.i64(ptr, 2), 806n, "user field at offset 16");
}
eq(pricing.ok(p.priceOrDefault, 7n), 70n);
eq(pricing.ok(p.priceOrDefault, 404n), -404n, "NotFound handled with its payload");
assert.deepEqual(pricing.failure(p.priceOrDefault, 401n), [T.Unauthorized, 401n], "Unauthorized preserved");
assertions++;
eq(pricing.failure(p.priceOrDefault, 403n)[0], T.Forbidden, "Forbidden preserved");
eq(pricing.ok(p.priceOrForbiddenCode, 403n), 1209n, "struct payload fields e.code + e.user");
eq(pricing.ok(p.priceOrForbiddenCode, 404n), -404n);
assert.deepEqual(pricing.failure(p.priceOrForbiddenCode, 401n), [T.Unauthorized, 401n]);
assertions++;
assert.deepEqual(pricing.failure(p.priceNoValidation, 404n), [T.NotFound, 404n]);
assertions++;
eq(pricing.ok(p.priceNoValidation, 5n), 50n);
eq(pricing.ok(p.priceAllHandled, 401n), -401n);
eq(pricing.ok(p.priceAllHandled, 403n), 1209n);
eq(pricing.ok(p.priceAllHandled, 404n), -404n);
eq(pricing.ok(p.priceAllHandled, 3n), 30n);
console.log(`  ✓ catchTag selective handling: ${assertions - before} assertions`);
before = assertions;

// --- Structs: linear-memory fields + fixed-offset loads/stores
eq(pricing.ok(p.orderTotal, 7n, 20n, 3n), 67n);
{
  const heapBefore = p.__ts_silk_heap_ptr();
  const ptr = pricing.ok(p.makeOrder, 21n);
  eq(Number(ptr), heapBefore, "struct is bump-allocated at $heap_ptr");
  eq(p.__ts_silk_heap_ptr(), heapBefore + 24, "3 fields = 24 bytes");
  eq(pricing.i64(ptr, 0), 21n, "id at offset 0");
  eq(pricing.i64(ptr, 1), 42n, "price at offset 8");
  eq(pricing.i64(ptr, 2), 3n, "qty at offset 16");
}
eq(pricing.ok(p.bumpQty, 10n, 2n), 105n);
{
  const heapBefore = p.__ts_silk_heap_ptr();
  eq(pricing.ok(p.localPoint, 4n, 5n), 25n);
  eq(p.__ts_silk_heap_ptr(), heapBefore, "scalar-replaced object allocates nothing");
}
console.log(`  ✓ struct fields: ${assertions - before} assertions`);
before = assertions;

// --- acquireRelease + scoped: cleanup counter on the success path and on the failure path
p.resetCounters();
eq(pricing.ok(p.useTwo, 1n, 2n), 102n);
eq(p.getAcquired(), 2n);
eq(p.getReleased(), 2n, "success path: both finalizers ran");
eq(p.getReleaseLog(), 21n, "LIFO: conn 2 released before conn 1");

p.resetCounters();
assert.deepEqual(pricing.failure(p.useTwo, 3n, 404n), [T.NotFound, 404n], "failure survives the finalizers");
assertions++;
eq(p.getAcquired(), 2n);
eq(p.getReleased(), 2n, "failure path: both finalizers ran");
eq(p.getReleaseLog(), 4043n, "LIFO on the failure path");
eq(p.__ts_silk_scope_depth(), 0, "finalizer stack is empty after a failure");

p.resetCounters();
assert.deepEqual(pricing.failure(p.useTwo, 5n, 500n), [T.NotFound, 500n]);
assertions++;
eq(p.getAcquired(), 1n, "second acquire failed");
eq(p.getReleased(), 1n, "only the acquired resource is released");
eq(p.getReleaseLog(), 5n);
eq(p.__ts_silk_scope_depth(), 0);

p.resetCounters();
eq(pricing.ok(p.leakyOpen, 9n), 9n);
eq(p.getReleased(), 1n, "exported entry closes the root scope");
assert.deepEqual(pricing.failure(p.leakyOpen, 500n), [T.NotFound, 500n]);
assertions++;
eq(p.getReleased(), 1n);

p.resetCounters();
eq(pricing.ok(p.scopedWithCapture, 10n, 4n), 18n);
eq(p.getReleased(), 1n);
eq(p.getReleaseLog(), 18n, "release closure read its captured variable");

p.resetCounters();
eq(pricing.ok(p.nestedScopes, 1n, 2n), 1022n, "inner scope closed before the outer scope continued");
eq(p.getReleased(), 2n);
eq(p.getReleaseLog(), 21n);
console.log(`  ✓ acquireRelease / scoped cleanup: ${assertions - before} assertions`);
before = assertions;

// --- Closures, f64, strings, folding, short-circuit
eq(pricing.ok(p.applyTwice, 5n), 17n);
eq(pricing.ok(p.mapDouble, 4n), 13n);
eq(pricing.ok(p.average, 1.5, 2.0), 1.75);
eq(pricing.ok(p.hypot, 3n, 4n), 5);
eq(pricing.ok(p.discounted, 200n), 100n);
eq(pricing.string(pricing.ok(p.greeting)), "hello, wasm");
eq(pricing.ok(p.folded, 1n), 4001n);
eq(pricing.ok(p.shortCircuit, 0n, 5n), 7n);
eq(pricing.ok(p.shortCircuit, 2n, 5n), 7n);
eq(pricing.ok(p.shortCircuit, 3n, 0n), 3n);
console.log(`  ✓ closures / f64 / strings / folding: ${assertions - before} assertions`);
before = assertions;

// --- Request pipeline, recursion, error loop, scoped op
p.resetCounters();
eq(pricing.ok(p.handleRequest, 4242n, 42n), 42201n);
eq(pricing.ok(p.handleRequest, 4242n, 43n), 43202n, "audit sequence advanced");
eq(pricing.ok(p.handleRequest, 1n, 42n), 401n);
eq(pricing.ok(p.handleRequest, 4242n, 999n), 404n, "NotFound raised inside the Users service closure");
eq(pricing.ok(p.handleRequest, 4242n, 1000000n), 404n);
eq(pricing.ok(p.handleRequest, 4242n, -1n), 400n);
eq(pricing.ok(p.deepChain, 20n), 225n);
eq(pricing.ok(p.errorLoop, 8n), 84n);
eq(pricing.ok(p.scopedOp, 5n), 22n);
console.log(`  ✓ request pipeline / deepChain / errorLoop / scopedOp: ${assertions - before} assertions`);
const pricingAssertions = assertions;
console.log(`  ✓ pricing.wasm (${pricing.size} bytes): all ${pricingAssertions} Effect.ts assertions passed!`);

// =================================================================================================
console.log("\n=== 2. VibeLang Scaled Fib -> WebAssembly ===");
const vib = compileAndLoad("examples/vibelang-fib/fib.vibe", "examples/vibelang-fib/fib.wasm");
const v = vib.exports;
const VT = vib.tags;
assert.deepEqual(VT, { Negative: 1, TooLarge: 2, Error: 3 });
assertions++;
eq(vib.ok(v.fib, 10n), 55n);
eq(vib.ok(v.scaledFib, 10n), 165n);
assert.deepEqual(vib.failure(v.scaledFib, -1n), [VT.Error, 422n]);
assertions++;

// throw + typed tags + recursion
eq(vib.ok(v.checked, 10n), 55n);
assert.deepEqual(vib.failure(v.checked, -3n), [VT.Negative, -3n]);
assertions++;
{
  const [tag, ptr] = vib.failure(v.checked, 91n);
  eq(tag, VT.TooLarge);
  eq(vib.i64(ptr, 0), 90n, "limit");
  eq(vib.i64(ptr, 1), 91n, "got");
}
eq(vib.ok(v.recFib, 15n), 610n);
assert.deepEqual(vib.failure(v.recFib, -1n), [VT.Negative, -1n]);
assert.deepEqual(vib.failure(v.recFibFrom, 5n), [VT.Negative, -5n], "failure propagates out of the recursion");
assertions += 2;

// try / catch + rethrow
eq(vib.ok(v.safeFib, 10n), 55n);
eq(vib.ok(v.safeFib, -2n), -1n);
eq(vib.ok(v.safeFib, 95n), -95n);
eq(vib.ok(v.onlyNegative, 6n), 8n);
eq(vib.ok(v.onlyNegative, -4n), 0n);
{
  const [tag, ptr] = vib.failure(v.onlyNegative, 100n);
  eq(tag, VT.TooLarge, "rethrow keeps the tag");
  eq(vib.i64(ptr, 1), 100n, "rethrow keeps the payload");
}

// provide + scoped + while/break/continue
eq(vib.ok(v.withScale, 10n, 5n), 275n);
eq(vib.ok(v.scaledFib, 10n), 165n, "Scale restored");
eq(vib.ok(v.scopedFib, 10n), 55n);
eq(v.getCleanups(), 1n, "cleanup on return");
assert.deepEqual(vib.failure(v.scopedFib, -1n), [VT.Negative, -1n]);
assertions++;
eq(v.getCleanups(), 2n, "cleanup on throw");
eq(v.__ts_silk_scope_depth(), 0);
eq(vib.ok(v.sumOdd, 10n), 25n);
console.log(`  ✓ fib.wasm (${vib.size} bytes): all ${assertions - pricingAssertions} VibeLang assertions passed!`);

// =================================================================================================
console.log("\n=== 3. Effect.ts Edge Cases -> WebAssembly ===");
const edge = compileAndLoad("examples/effect-edge-cases/edge.ts", "examples/effect-edge-cases/edge.wasm");
const e = edge.exports;
const ET = edge.tags;
const edgeStart = assertions;
assert.deepEqual(ET, { Neg: 1, Unlucky: 2, Error: 3 });
assertions++;

// Each case: [export, args, expected result, expected error tag, expected cleanup log].
// A tag of 0 means success. The finalizer stack must be empty after every call.
const cases = [
  // inlined gen inside catchAll: early return, partial work before a failure
  ["genInCatch", [0n], 7n, 0, 1n],
  ["genInCatch", [4n], 9n, 0, 11n],
  ["genInCatch", [-3n], -1003n, 0, 1n],
  // a failing handler raises the new error; other tags pass through untouched
  ["handlerFails", [-4n], 0n, ET.Unlucky, 0n],
  ["handlerFails", [13n], 0n, ET.Unlucky, 0n],
  ["handlerFails", [5n], 10n, 0, 0n],
  // a failing finalizer is discarded and the pending failure survives it
  ["finalizerFails", [5n], 10n, 0, 1n],
  ["finalizerFails", [13n], 0n, ET.Unlucky, 1n],
  // scopes opened and closed inside a loop
  ["loopScoped", [4n], 12n, 0, 6n],
  // return and fail from inside a loop in an inlined gen
  ["returnInLoop", [7n], 21n, 0, 0n],
  ["returnInLoop", [70n], -99n, 0, 0n],
  // one resource per recursion level: 3 finalizers pending across calls, released newest first
  ["nestAll", [3n], -1n, 0, 123n],
  // failing arm of a conditional, compound assignment and ++ on a module global
  ["condFail", [3n], 5n, 0, 0n],
  ["condFail", [9n], 0n, ET.Neg, 0n],
  // f64 struct fields, f64 locals, integer division, bit operators, Math
  ["vecTest", [3, 4], 28, 0, 0n],
  ["floatLocal", [3n], -7, 0, 0n],
  ["intDiv", [17n, 5n], 5n, 0, 0n],
  ["bits", [5n], ((5n << 3n) | 1n) ^ ((5n >> 1n) & (BigInt.asUintN(64, ~0n) >> 60n)), 0, 0n],
  ["minmax", [3n, 7n], 177n, 0, 0n],
  // try/catch with continue inside a loop
  ["tryLoop", [4n], 1017n, 0, 0n],
  // closures: captured variable, function passed as a value, call through a parameter
  ["closures", [2n], 46n, 0, 0n],
  ["closureFails", [12n], 13n, 0, 0n],
  ["closureFails", [3n], 14n, 0, 0n],
  // e._tag inside a catchAll handler
  ["tagOfCaught", [13n], 13013n, 0, 0n],
  ["tagOfCaught", [-2n], 1n, 0, 0n],
  // constant folding + dead branches that call undefined functions
  ["constFold", [1n], 214n, 0, 0n],
  // Link soundness: function references, rethrow, scope through a function reference
  ["viaMapCaught", [5n], 10n, 0, 0n],
  ["viaMapCaught", [-5n], -7n, 0, 0n],
  ["viaMapCaught", [13n], 0n, ET.Unlucky, 0n],
  ["viaMapCaller", [5n], 10n, 0, 1n],
  ["viaMapCaller", [-5n], 0n, ET.Neg, 0n],
  ["rethrowCaught", [13n], -13n, 0, 0n],
  ["rethrowCaught", [-2n], 0n, ET.Neg, 0n],
  ["rethrowCaught", [4n], 8n, 0, 0n],
  ["scopedViaMap", [6n], 6006n, 0, 6n],
  ["floatField", [3n], 6.5, 0, 0n],
  // module-level closures
  ["moduleClosures", [4n], 113n, 0, 0n],
];
for (const [name, args, want, tag, log] of cases) {
  e.reset();
  const got = e[name](...args);
  const label = `${name}(${args.join(", ")})`;
  eq(e.__ts_silk_err_tag(), tag, `${label} error tag`);
  eq(got, want, `${label} result`);
  eq(e.getLog(), log, `${label} cleanup log`);
  eq(e.__ts_silk_scope_depth(), 0, `${label} finalizer stack`);
}

// Traps: integer division by zero, and finalizer-stack overflow (more pending finalizers than fit).
assert.throws(() => e.intDiv(1n, 0n), WebAssembly.RuntimeError);
assert.throws(() => e.nestAll(100000n), WebAssembly.RuntimeError);
assertions += 2;
console.log(`  ✓ edge.wasm (${edge.size} bytes): all ${assertions - edgeStart} edge-case assertions passed!`);

// Regression cases from review: [export, args, expected result]. None may leave a pending error.
const review = compileAndLoad("examples/effect-edge-cases/review.ts", "examples/effect-edge-cases/review.wasm");
const r = review.exports;
const reviewStart = assertions;
const reviewCases = [
  ["failingArgumentUnderCatch", [], 42n], // catchTag stays when an argument of the call fails
  ["serviceArgumentUnderProvide", [], 9n], // provideService stays when an argument reads the service
  ["failingFinalizerExpression", [], 42n], // a finalizer expression that fails is a failure of the caller
  ["blockShadowedService", [], 9n], // a block-local binding does not hide a service read outside it
  ["shadowedMath", [], 42n], // a parameter named Math is a closure call, not a builtin
  ["shadowedFunctionUnderScoped", [], 1n], // a local closure shadowing a function keeps Effect.scoped
  ["capturedErrorRethrow", [], 42n], // a closure that captures a caught error re-raises its tag
  ["storedZeroArgFinalizer", [], 7n], // a finalizer closure with no parameter
  ["localCallbackInMap", [], 5n], // Effect.map calls a local closure
  ["annotatedLayoutWins", [], 1n], // the annotation picks between two interfaces with the same fields
  ["nestedLayouts", [], 2n], // two layouts that differ only in a nested layout
  ["joinedReturnTypes", [0n], 1.5], // an inlined gen returning i64 on one path and f64 on another
  ["floatHandlerResult", [], 1.5], // a catch handler returning f64
  ["floatThroughMap", [], 2.5], // an f64 value through Effect.map
  ["nanIsFalsy", [0], 2n], // NaN is falsy
  ["negativeZero", [], -Infinity], // constant folding keeps -0.0
];
for (const [name, args, want] of reviewCases) {
  const got = r[name](...args);
  eq(r.__ts_silk_err_tag(), 0, `${name} leaves no pending error`);
  eq(got, want, name);
  eq(r.__ts_silk_scope_depth(), 0, `${name} finalizer stack`);
}
const closureParam = compileAndLoad("examples/effect-edge-cases/closure-param.ts", "examples/effect-edge-cases/closure-param.wasm");
eq(closureParam.sections.has(4), true, "table section exists without table entries");
assert.throws(() => closureParam.exports.invoke(0n), WebAssembly.RuntimeError);
assertions++;
console.log(`  ✓ review.wasm + closure-param.wasm: all ${assertions - reviewStart} review regression assertions passed!`);

// Second-review cases: each is compiled on its own. It either returns the listed values with no
// diagnostics, or the compiler must refuse it with the listed diagnostic.
{
  const start = assertions;
  const dir = mkdtempSync(path.join(os.tmpdir(), "ts-silk-review-"));
  let refused = 0;
  for (const c of reviewCases2) {
    const input = path.join(dir, `${c.name}.ts`);
    const output = path.join(dir, `${c.name}.wasm`);
    writeFileSync(input, c.source);
    // `aot` exits 1 exactly when it refuses the program; it still writes the module.
    const run = spawnSync(bin, ["aot", input, "-o", output], { encoding: "utf8" });
    assert.equal(run.status, c.diagnostic ? 1 : 0, `${c.name}: exit status\n${run.stdout}${run.stderr}`);
    const module = new WebAssembly.Module(readFileSync(output)); // must validate even when refused
    const diagnostics = WebAssembly.Module.customSections(module, "ts-silk.diagnostics")
      .map((buf) => new TextDecoder().decode(buf).trim())
      .join("\n");
    if (c.diagnostic) {
      refused++;
      eq(diagnostics.includes(c.diagnostic), true, `${c.name} (${c.about}) must be refused with "${c.diagnostic}", got: ${diagnostics || "no diagnostic"}`);
      continue;
    }
    eq(diagnostics, "", `${c.name} (${c.about}) compiles without diagnostics`);
    const ex = new WebAssembly.Instance(module).exports;
    for (const [call, want, wantTag = 0] of c.checks) {
      const got = call(ex);
      eq(ex.__ts_silk_err_tag(), wantTag, `${c.name} ${call} error tag`);
      eq(got, want, `${c.name} (${c.about}) ${call}`);
      eq(ex.__ts_silk_scope_depth(), 0, `${c.name} ${call} finalizer stack`);
    }
  }
  console.log(`  ✓ review-cases.mjs: ${reviewCases2.length} programs (${refused} refused with a diagnostic), all ${assertions - start} assertions passed!`);
}

// =================================================================================================
// Benchmarks. Inputs are data-dependent, and each checksum must equal a plain-JS reference.
function bench(name, n, call, reference) {
  let warm = 0n;
  for (let i = 0; i < 20000; i++) warm += call(i);
  let acc = 0n;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) acc += call(i);
  const ms = performance.now() - t0;
  let expected = 0n;
  for (let i = 0; i < n; i++) expected += reference(i);
  eq(acc, expected, `${name} checksum`);
  eq(p.__ts_silk_err_tag(), 0, `${name} leaves no pending failure`);
  eq(p.__ts_silk_scope_depth(), 0, `${name} leaves no pending finalizer`);
  p.__ts_silk_heap_reset(); // the host frees every request-scoped struct at once
  const nsPerOp = ((ms * 1e6) / n).toFixed(1).padStart(8);
  console.log(`  ${name.padEnd(52)} ${nsPerOp} ns/op   checksum=${acc}`);
}

const N = 1_000_000;
console.log(`\n=== 4. AOT WebAssembly Benchmarks (checksums verified against JS references) ===`);

// B1b: request happy path (auth + parse + 2 service closures + format).
p.resetCounters();
let seq = 20000; // the audit sequence after the warm-up calls
bench("B1b request happy path (auth+parse+2 services)", N,
  (i) => p.handleRequest(4242n, BigInt(i & 511)),
  (i) => {
    seq++;
    return BigInt((i & 511) * 1000 + 200 + (seq & 63));
  });

// B1c: typed NotFound raised in the Users service, recovered by catchTag.
bench("B1c request typed 404 (fail + catchTag)", N,
  (i) => p.handleRequest(4242n, (i & 1) === 0 ? 999n : BigInt(1000000 + (i & 7))),
  () => 404n);

// B2: 16..23-deep recursive Effect.gen chain with a service read.
bench("B2  deepChain(16..23)", N,
  (i) => p.deepChain(BigInt(16 + (i & 7))),
  (i) => {
    const n = 16 + (i & 7);
    return BigInt(15 + (n * (n + 1)) / 2);
  });

// B3: 96..103 iterations of fail / catchTag per call.
const errorLoopRef = (iters) => {
  let acc = 0;
  for (let x = 0; x < iters; x++) acc += (x & 3) === 0 ? x + 1 : x * 3 + 1;
  return BigInt(acc);
};
bench("B3  errorLoop(96..103) (tight fail/catchTag loop)", N / 10,
  (i) => p.errorLoop(BigInt(96 + (i & 7))),
  (i) => errorLoopRef(96 + (i & 7)));

// B4: scoped + acquireRelease with a heap struct and a finalizer closure.
p.resetCounters();
bench("B4  scopedOp (scoped + acquireRelease cleanup)", N,
  (i) => p.scopedOp(BigInt(i & 1023)),
  (i) => BigInt(((i & 1023) * 3 + 7) & 65535));
eq(p.getReleased(), BigInt(N + 20000), "B4: one finalizer ran per scoped call");
eq(p.__ts_silk_heap_ptr(), p.__ts_silk_heap_base(), "heap reset returns $heap_ptr to the heap base");

// The bump allocator grew linear memory on demand: 1,020,000 requests x 24-byte User structs.
const pagesAfter = p.memory.buffer.byteLength / 65536;
eq(pagesAfter > pricing.initialPages, true, "memory.grow extended linear memory");
eq(pagesAfter >= Math.ceil((4096 + (N + 20000) * 24) / 65536), true, "memory covers the largest heap");
console.log(`  linear memory grew ${pricing.initialPages} -> ${pagesAfter} pages via memory.grow`);

console.log(`\nAll ${assertions} WebAssembly assertions passed.`);
