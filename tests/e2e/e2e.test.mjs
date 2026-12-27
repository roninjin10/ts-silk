#!/usr/bin/env node
// Tier 3 end-to-end suite for ts-silk. Runs under both runtimes:
//
//   bun  tests/e2e/e2e.test.mjs
//   node tests/e2e/e2e.test.mjs
//
// Every test drives a real process: the native binary, `node bin/ts-silk.mjs`, the emitted JS in a
// child `node` / `bun`, and the AOT Wasm in a child `node` / `bun` (tests/e2e/wasm-runner.mjs).
//
// Environment:
//   TS_SILK_E2E_CORPUS  directory of real-world .ts files for the parse smoke test
//                       (default: ~/tevm-monorepo/packages when present)
//   TS_SILK_E2E_FILTER  run only tests whose name contains this string
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { releaseBinary } from "../../scripts/native-targets.mjs";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const fixtures = path.join(here, "fixtures");
const runnerScript = path.join(here, "wasm-runner.mjs");
const nativeBin = releaseBinary(root);
const wrapper = path.join(root, "bin/ts-silk.mjs");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const thisRuntime = typeof Bun !== "undefined" ? "bun" : "node";

// ---- harness --------------------------------------------------------------------------------------

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const filter = process.env.TS_SILK_E2E_FILTER ?? "";
const scratch = mkdtempSync(path.join(os.tmpdir(), "ts-silk-e2e-"));
const tmp = (name) => {
  const dir = path.join(scratch, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

function which(cmd) {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
const nodeExe = which("node");
const bunExe = which("bun");
const wasmValidate = which("wasm-validate");

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000, ...opts });
  if (r.error) throw new Error(`${cmd} ${args.join(" ")}: ${r.error.message}`);
  return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, out: r.stdout + r.stderr };
}

// Two ways a user runs the CLI: the native binary, and the npm wrapper under `node`.
const CLIS = [
  { name: "native", run: (args, opts) => run(nativeBin, args, opts) },
  { name: "node bin/ts-silk.mjs", run: (args, opts) => run(nodeExe, [wrapper, ...args], opts) },
];
const RUNTIMES = [
  { name: "node", exe: nodeExe },
  { name: "bun", exe: bunExe },
];

/** A process that ended by itself, not by a signal or a Silk/Rust-style crash report. */
function assertNoCrash(r, label) {
  assert.equal(r.signal, null, `${label}: killed by ${r.signal}`);
  assert.doesNotMatch(r.out, /panic|SIGSEGV|SIGABRT|stack overflow|internal compiler error/i, `${label}: crash output\n${r.out}`);
}

// ---- 1. info / help -------------------------------------------------------------------------------

for (const cli of CLIS) {
  test(`[${cli.name}] no arguments prints the banner and exits 0`, () => {
    const r = cli.run([]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, new RegExp(`^ts-silk v${pkg.version.replaceAll(".", "\\.")} `));
    assert.match(r.stdout, /Commands: ts-silk aot <file> -o <out\.wasm> \| check <file> \| emit <file>/);
  });

  test(`[${cli.name}] info prints the banner and exits 0`, () => {
    const r = cli.run(["info"]);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.stdout, cli.run([]).stdout, "`info` is the default command");
  });

  test(`[${cli.name}] --help lists every command and option`, () => {
    const r = cli.run(["--help"]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /^Usage: ts-silk \[options\] <command> <input>/);
    assert.match(r.stdout, /Command: aot \| check \| emit \| info/);
    assert.match(r.stdout, /-o, --out <value>/);
  });

  test(`[${cli.name}] --version prints the package.json version`, () => {
    const r = cli.run(["--version"]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, new RegExp(pkg.version.replaceAll(".", "\\.")));
  });
}

for (const cli of CLIS) {
  test(`[${cli.name}] unknown commands fail instead of showing info`, () => {
    const r = cli.run(["chekc", path.join(fixtures, "valid.ts")]);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /error: unknown command: chekc/);
  });

  test(`[${cli.name}] check and emit report syntax errors before writing`, () => {
    const dir = tmp(`bad-syntax-${cli.name.replace(/\W+/g, "-")}`);
    const dest = path.join(dir, "out.js");
    writeFileSync(dest, "keep");
    for (const source of ["const x = ;", 'const y = "oops']) {
      const file = path.join(dir, "bad.ts");
      writeFileSync(file, source);
      for (const args of [["check", file], ["emit", file], ["emit", file, "-o", dest]]) {
        const r = cli.run(args);
        assert.equal(r.status, 1, r.out);
        assert.match(r.out, /^error: .+/m);
      }
      assert.equal(readFileSync(dest, "utf8"), "keep");
    }
  });

  test(`[${cli.name}] emit -o writes the same bytes as stdout`, () => {
    const dir = tmp(`emit-output-${cli.name.replace(/\W+/g, "-")}`);
    const file = path.join(fixtures, "emit.ts");
    const expected = cli.run(["emit", file]);
    assert.equal(expected.status, 0, expected.out);
    assert.ok(expected.stdout.length);
    const r = cli.run(["emit", file, "-o", "out.js"], { cwd: dir });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.stdout, "");
    assert.equal(readFileSync(path.join(dir, "out.js"), "utf8"), expected.stdout);
  });
}

// ---- 2. check: valid programs ---------------------------------------------------------------------

const VALID = ["valid.ts", "valid.effect.ts", "valid.vibe", "emit.ts"];
for (const cli of CLIS) {
  for (const file of VALID) {
    test(`[${cli.name}] check ${file} -> 0 errors, exit 0`, () => {
      const r = cli.run(["check", path.join(fixtures, file)]);
      assert.equal(r.status, 0, r.out);
      assert.equal(r.stdout.trim(), "ts-silk check: 0 errors");
    });
  }
}

// ---- 3. check: type errors ------------------------------------------------------------------------

const TYPE_ERRORS = [
  {
    code: "TS2322",
    src: `const x: number = "s";\n`,
    messages: ["Type 'string' is not assignable to type 'number'."],
  },
  {
    code: "TS2554",
    src: `function f(a: number): number { return a; }\nf(1, 2);\n`,
    messages: ["Expected 1 arguments, but got 2."],
  },
  {
    code: "TS2339",
    src: `const o = { a: 1 };\no.b;\n`,
    messages: ["Property 'b' does not exist on type '{ a: number; }'."],
  },
  {
    code: "TS2741",
    src: `interface P { x: number; y: number }\nconst p: P = { x: 1 };\n`,
    messages: ["Property 'y' is missing in type '{ x: number; }' but required in type 'P'."],
  },
  {
    code: "TS2451",
    src: `let a = 1;\nlet a = 2;\n`,
    // tsc reports TS2451 on both declarations.
    messages: ["Cannot redeclare block-scoped variable 'a'.", "Cannot redeclare block-scoped variable 'a'."],
  },
];
{
  const dir = tmp("type-errors");
  for (const t of TYPE_ERRORS) writeFileSync(path.join(dir, `${t.code}.ts`), t.src);
  for (const cli of CLIS) {
    for (const t of TYPE_ERRORS) {
      test(`[${cli.name}] check ${t.code} -> exit 1 with diagnostic`, () => {
        const r = cli.run(["check", path.join(dir, `${t.code}.ts`)]);
        assertNoCrash(r, t.code);
        assert.equal(r.status, 1, r.out);
        const lines = r.out.split("\n").filter((l) => l.startsWith("error: "));
        assert.deepEqual(lines, t.messages.map((m) => `error: ${m}`));
      });
    }
  }
}

// Scanner failures found by the parser fuzzer must reach both CLI entry points.
const SCANNER_ERRORS = [
  ["27-unterminated-string.ts", "Unterminated string literal."],
  ["28-unterminated-template.ts", "Unterminated template literal."],
  ["29-open-comment.ts", "'*/' expected."],
  ["30-leading-zero.ts", "Decimals with leading zeros are not allowed."],
  ["31-numeric-separator.ts", "Multiple consecutive numeric separators are not permitted."],
];
for (const cli of CLIS) {
  for (const [file, message] of SCANNER_ERRORS) {
    test(`[${cli.name}] check scanner error in ${file}`, () => {
      const r = cli.run(["check", path.join(root, "testdata/diff", file)]);
      assertNoCrash(r, file);
      assert.equal(r.status, 1, r.out);
      assert.ok(r.out.split("\n").includes(`error: ${message}`), r.out);
    });
  }
}

// ---- 4. check: missing input ----------------------------------------------------------------------

for (const cli of CLIS) {
  test(`[${cli.name}] check on a missing file exits non-zero without a crash`, () => {
    const missing = path.join(scratch, "does-not-exist.ts");
    const r = cli.run(["check", missing]);
    assertNoCrash(r, "missing file");
    assert.notEqual(r.status, 0);
    assert.match(r.out, /NotFound|not found|no such file/i, "says the file was not found");
  });

  test(`[${cli.name}] aot on a missing file exits non-zero and writes no module`, () => {
    const dir = tmp(`missing-aot-${cli.name.replace(/\W+/g, "-")}`);
    const out = path.join(dir, "out.wasm");
    const r = cli.run(["aot", path.join(dir, "nope.ts"), "-o", out]);
    assertNoCrash(r, "missing aot input");
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(out), false);
  });
}

// ---- 5. emit: execute the emitted JavaScript --------------------------------------------------------

const EMIT_EXPECTED = [25, 7, 10, [2, 4, 6, 8], 120, 30, 30, 3, "big", "hello ts"];
for (const cli of CLIS) {
  test(`[${cli.name}] emit erases interfaces, aliases, annotations and generics`, () => {
    const r = cli.run(["emit", path.join(fixtures, "emit.ts")]);
    assert.equal(r.status, 0, r.out);
    const js = r.stdout;
    for (const ts of [/\binterface\b/, /\btype\s+\w+\s*=/, /:\s*(number|string|Point|Line|Name|Reducer)\b/, /<number>/, /Array<|Pair</]) {
      assert.doesNotMatch(js, ts, `emitted JS still contains ${ts}`);
    }
    const dir = tmp(`emit-${cli.name.replace(/\W+/g, "-")}`);
    const mod = path.join(dir, "emit.mjs");
    writeFileSync(mod, js);
    for (const rt of RUNTIMES) {
      const program = `import(${JSON.stringify(mod)}).then((m) => console.log(JSON.stringify({ main: JSON.parse(m.main()), greet: m.greet("e2e") })))`;
      const exec = run(rt.exe, ["-e", program]);
      assert.equal(exec.status, 0, `${rt.name} failed to run emitted JS:\n${exec.out}\n--- JS ---\n${js}`);
      const got = JSON.parse(exec.stdout.trim());
      assert.deepEqual(got.main, EMIT_EXPECTED, `${rt.name} main()`);
      assert.equal(got.greet, "hello e2e", `${rt.name} greet()`);
    }
  });
}

// ---- 6. aot: Effect.ts and VibeLang to Wasm, executed in Bun and Node -------------------------------

const AOT_PROGRAMS = [
  {
    file: "shop.effect.ts",
    tags: { NotFound: 1, Forbidden: 2 },
    services: ["TaxRate"],
    exports: ["price", "withTax", "priceOrZero", "priceAll", "useTwo", "getAcquired", "getReleased", "getReleaseLog"],
    // [fn, args, expected]: expected.value is the i64 result; tag/payload/fields describe a failure.
    calls: [
      ["price", [5], { value: 15n }],
      ["price", [404], { tag: "NotFound", payload: 404n }],
      // Struct payload: [_tag id][code][user] at 8-byte offsets.
      ["price", [403], { tag: "Forbidden", fields: [2n, 403n, 410n] }],
      ["withTax", [100], { value: 360n }], // service read: 300 + 300 * 20 / 100
      ["withTax", [404], { tag: "NotFound", payload: 404n }],
      ["priceOrZero", [404], { value: -404n }], // catchTag handles NotFound with its payload
      ["priceOrZero", [403], { tag: "Forbidden", fields: [2n, 403n, 410n] }], // other tags propagate
      ["priceAll", [403], { value: -1n }], // catchAll
      ["priceAll", [7], { value: 21n }],
      // acquireRelease + scoped: both finalizers run newest first (log 0 -> 2 -> 21).
      ["useTwo", [1, 2], { value: 102n }],
      ["getReleaseLog", [], { value: 21n }],
      // Second acquire fails: the first resource is still released (log 21 -> 213).
      ["useTwo", [3, 500], { tag: "NotFound", payload: 500n }],
      ["getAcquired", [], { value: 3n }],
      ["getReleased", [], { value: 3n }],
      ["getReleaseLog", [], { value: 213n }],
    ],
  },
  {
    file: "counter.vibe",
    tags: { Negative: 1, TooLarge: 2 },
    services: [],
    exports: ["triangle", "checked", "safe", "scopedTriangle", "getCleanups"],
    calls: [
      ["triangle", [10], { value: 55n }],
      ["triangle", [0], { value: 0n }],
      ["checked", [4], { value: 10n }],
      ["checked", [-3], { tag: "Negative", payload: -3n }],
      // `throw new TooLarge({ limit, got })`: struct payload [limit][got].
      ["checked", [2000], { tag: "TooLarge", fields: [1000n, 2000n] }],
      ["safe", [-3], { value: -1n }], // try/catch on e._tag
      ["safe", [2000], { value: -2000n }], // e.got from the struct payload
      ["safe", [6], { value: 21n }],
      // Finalizer runs on success and on failure.
      ["scopedTriangle", [4], { value: 10n }],
      ["scopedTriangle", [-1], { tag: "Negative", payload: -1n }],
      ["getCleanups", [], { value: 2n }],
    ],
  },
];

function executeWasm(rt, wasm, program) {
  const calls = program.calls.map(([fn, args, exp]) => ({ fn, args: args.map(String), fields: exp.fields?.length ?? 0 }));
  const r = run(rt.exe, [runnerScript, wasm, JSON.stringify(calls)]);
  assert.equal(r.status, 0, `${rt.name} wasm-runner failed:\n${r.out}`);
  return JSON.parse(r.stdout.trim());
}

function assertWasmBehaviour(report, program, label) {
  const big = (v) => (v === null ? null : BigInt(v.replace(/n$/, "")));
  assert.equal(report.imports, 0, `${label}: module has no imports`);
  assert.deepEqual(report.diagnostics, [], `${label}: no ts-silk.diagnostics section`);
  assert.deepEqual(report.tags, program.tags, `${label}: closed-world tag registry`);
  assert.deepEqual(report.services, program.services, `${label}: service registry`);
  for (const name of [...program.exports, "memory", "__ts_silk_err_tag", "__ts_silk_err_val", "__ts_silk_scope_depth"]) {
    assert.ok(report.exports.includes(name), `${label}: exports ${name}`);
  }
  program.calls.forEach(([fn, args, exp], i) => {
    const got = report.results[i];
    const where = `${label}: ${fn}(${args.join(", ")})`;
    assert.equal(got.trap, null, `${where} trapped: ${got.trap}`);
    assert.equal(got.scopeDepth, 0, `${where}: finalizer stack empty after the call`);
    if (exp.tag) {
      assert.equal(got.tag, program.tags[exp.tag], `${where}: error tag ${exp.tag}`);
      if ("payload" in exp) assert.equal(big(got.payload), exp.payload, `${where}: error payload`);
      if (exp.fields) assert.deepEqual(got.payloadFields.map(big), exp.fields, `${where}: struct payload fields`);
    } else {
      assert.equal(got.tag, 0, `${where}: no pending failure (tag ${got.tag})`);
      assert.equal(big(got.value), exp.value, `${where}: result`);
    }
  });
}

for (const cli of CLIS) {
  for (const program of AOT_PROGRAMS) {
    for (const mode of ["relative", "absolute"]) {
      test(`[${cli.name}] aot ${program.file} (${mode} paths) -> valid Wasm, exact results in node + bun`, () => {
        const dir = tmp(`aot-${cli.name.replace(/\W+/g, "-")}-${mode}-${program.file}`);
        copyFileSync(path.join(fixtures, program.file), path.join(dir, program.file));
        const wasm = path.join(dir, "out.wasm");
        const args = mode === "relative" ? ["aot", program.file, "-o", "out.wasm"] : ["aot", path.join(dir, program.file), "-o", wasm];
        // Relative mode runs from the scratch dir; absolute mode runs from elsewhere on purpose.
        const r = cli.run(args, { cwd: mode === "relative" ? dir : os.tmpdir() });
        assertNoCrash(r, "aot");
        assert.equal(r.status, 0, r.out);
        assert.doesNotMatch(r.out, /^error:/m);
        assert.match(r.stdout, /ts-silk aot: compiled .+ -> .+/);
        assert.ok(existsSync(wasm) && statSync(wasm).size > 8, "module written");
        assert.deepEqual([...readFileSync(wasm).subarray(0, 8)], [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0], "wasm magic + version 1");

        if (wasmValidate) {
          const v = run(wasmValidate, [wasm]);
          assert.equal(v.status, 0, `wasm-validate:\n${v.out}`);
        } else {
          console.log("    (wasm-validate not on PATH; skipped binary validation)");
        }
        for (const rt of RUNTIMES) {
          const report = executeWasm(rt, wasm, program);
          assert.equal(report.runtime, rt.name);
          assertWasmBehaviour(report, program, `${program.file} in ${rt.name}`);
        }
      });
    }
  }
}

// ---- 7. aot: unsupported constructs -----------------------------------------------------------------

const UNSUPPORTED = [
  {
    name: "exponent operator",
    src: `export function f(a: number): number { return a ** 2; }\n`,
    error: "error: unsupported binary operator: `a ** 2`",
  },
  {
    name: "reassigned closure capture",
    src: `export function f(a: number): number {\n  let x = 1;\n  const g = () => x + a;\n  x = 5;\n  return g();\n}\n`,
    error: "error: closure captures a variable that is reassigned; captures are by value: `x`",
  },
  {
    name: "top-level statement",
    src: `class K {}\nexport function f(): number { return 1; }\n`,
    error: "error: top-level statement is not executed; only declarations are compiled: `class K {}`",
  },
];
for (const cli of CLIS) {
  for (const u of UNSUPPORTED) {
    test(`[${cli.name}] aot refuses ${u.name}: exit 1, error on stdout, diagnostics section`, () => {
      const dir = tmp(`unsupported-${cli.name.replace(/\W+/g, "-")}-${u.name.replace(/\W+/g, "-")}`);
      writeFileSync(path.join(dir, "bad.ts"), u.src);
      const r = cli.run(["aot", "bad.ts", "-o", "bad.wasm"], { cwd: dir });
      assertNoCrash(r, u.name);
      assert.equal(r.status, 1, r.out);
      assert.ok(r.stdout.split("\n").includes(u.error), `stdout has ${JSON.stringify(u.error)}:\n${r.stdout}`);
      assert.doesNotMatch(r.stdout, /ts-silk aot: compiled/);
      // The module is still written; the diagnostic is recorded in its custom section and the
      // unsupported construct traps.
      const bytes = readFileSync(path.join(dir, "bad.wasm"));
      const module = new WebAssembly.Module(bytes);
      const sections = WebAssembly.Module.customSections(module, "ts-silk.diagnostics").map((b) => new TextDecoder().decode(b));
      assert.ok(sections.join("\n").includes(u.error.replace(/^error: /, "")), `diagnostics section: ${sections}`);
      if (wasmValidate) assert.equal(run(wasmValidate, [path.join(dir, "bad.wasm")]).status, 0, "still a valid module");
    });
  }
}

// ---- 8. real-world parse smoke test -----------------------------------------------------------------

function tsFiles(dir, limit, out = []) {
  if (out.length >= limit || !existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= limit) break;
    if (ent.name === "node_modules" || ent.name.startsWith(".") || ent.name === "dist" || ent.name === "build") continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) tsFiles(p, limit, out);
    else if (/\.(ts|tsx|mts|cts)$/.test(ent.name) && !ent.name.endsWith(".d.ts") && statSync(p).size < 64 * 1024) out.push(p);
  }
  return out;
}

test("check parses the repository's own TypeScript and VibeLang without crashing", () => {
  const files = [
    path.join(root, "PACKAGE.ts"),
    path.join(root, "WORKSPACE.ts"),
    ...tsFiles(path.join(root, "testdata"), 100),
    ...tsFiles(path.join(root, "examples"), 100),
    path.join(root, "examples/vibelang-fib/fib.vibe"),
    ...readdirSync(fixtures).map((f) => path.join(fixtures, f)),
  ];
  assert.ok(files.length >= 15, `found ${files.length} files`);
  for (const f of files) {
    const r = run(nativeBin, ["check", f]);
    assertNoCrash(r, f);
    assert.ok(r.status === 0 || r.status === 1, `${f}: exit ${r.status}\n${r.out}`);
    if (r.status === 0) assert.match(r.stdout, /ts-silk check: 0 errors/, f);
    else assert.match(r.out, /^error: /m, `${f}: exit 1 must print a diagnostic`);
  }
});

const corpus = process.env.TS_SILK_E2E_CORPUS ?? path.join(os.homedir(), "tevm-monorepo/packages");
test(`check survives a real-world corpus (${corpus})`, () => {
  const files = tsFiles(corpus, 60);
  if (files.length === 0) {
    console.log(`    (no corpus at ${corpus}; set TS_SILK_E2E_CORPUS to enable)`);
    return;
  }
  let clean = 0;
  for (const f of files) {
    const r = run(nativeBin, ["check", f]);
    assertNoCrash(r, f);
    assert.ok(r.status === 0 || r.status === 1, `${f}: exit ${r.status}\n${r.out}`);
    assert.doesNotMatch(r.stderr, /unhandled error/, `${f}: unhandled error\n${r.stderr}`);
    if (r.status === 0) clean++;
  }
  console.log(`    ${files.length} files checked, ${clean} with 0 errors, 0 crashes`);
});

// ---- 9. npm packaging -------------------------------------------------------------------------------

const PLATFORM_KEY = `${process.platform}-${process.arch}`;

test("package.json wires the bin and the per-platform optionalDependencies", () => {
  assert.equal(pkg.bin["ts-silk"], "./bin/ts-silk.mjs");
  assert.ok(pkg.files.includes("bin/"));
  const src = readFileSync(wrapper, "utf8");
  assert.ok(src.startsWith("#!/usr/bin/env node\n"), "wrapper has a node shebang");
  const mapped = [...src.matchAll(/pkg: "(@ts-silk\/[\w-]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(Object.keys(pkg.optionalDependencies).sort(), mapped, "wrapper PLATFORM_MAP == optionalDependencies");
  for (const [name, version] of Object.entries(pkg.optionalDependencies)) {
    assert.equal(version, pkg.version, `${name} pinned to the root version`);
  }
});

test("staged dist/npm/ packages match optionalDependencies", () => {
  const distDir = path.join(root, "dist/npm");
  assert.ok(existsSync(distDir), "run `bun scripts/pack-npm.mjs` to stage dist/npm/");
  const staged = readdirSync(distDir).filter((d) => statSync(path.join(distDir, d)).isDirectory());
  assert.ok(staged.includes(PLATFORM_KEY), `host platform ${PLATFORM_KEY} is staged`);
  for (const dir of staged) {
    const p = JSON.parse(readFileSync(path.join(distDir, dir, "package.json"), "utf8"));
    const [os_, cpu] = dir.split("-");
    assert.equal(p.name, `@ts-silk/${dir}`);
    assert.equal(pkg.optionalDependencies[p.name], p.version, `${p.name}@${p.version} listed in optionalDependencies`);
    assert.equal(p.version, pkg.version);
    assert.deepEqual(p.os, [os_]);
    assert.deepEqual(p.cpu, [cpu]);
    assert.deepEqual(p.files, ["bin/"]);
    const exe = path.join(distDir, dir, "bin", os_ === "win32" ? "ts-silk.exe" : "ts-silk");
    assert.ok(existsSync(exe), `${exe} exists`);
    if (os_ !== "win32") assert.ok(statSync(exe).mode & 0o111, `${exe} is executable`);
  }
  // The host's staged binary runs and reports the same version as the release build.
  const stagedExe = path.join(distDir, PLATFORM_KEY, "bin/ts-silk");
  assert.equal(run(stagedExe, ["--version"]).stdout, run(nativeBin, ["--version"]).stdout);
});

test("wrapper resolves the local release build and forwards argv, stdout and exit code", () => {
  const ok = run(nodeExe, [wrapper, "check", path.join(fixtures, "valid.ts")]);
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, run(nativeBin, ["check", path.join(fixtures, "valid.ts")]).stdout);
  assert.equal(ok.stderr, "", "no resolver noise on stderr");
  const bad = run(nodeExe, [wrapper, "aot", "bad.ts", "-o", "bad.wasm"], {
    cwd: (() => {
      const d = tmp("wrapper-exit");
      writeFileSync(path.join(d, "bad.ts"), UNSUPPORTED[0].src);
      return d;
    })(),
  });
  assert.equal(bad.status, 1, "exit code 1 forwarded");
});

test("wrapper honours TS_SILK_BIN", () => {
  const dir = tmp("ts-silk-bin");
  const fake = path.join(dir, "fake-ts-silk");
  writeFileSync(fake, "#!/bin/sh\necho fake \"$@\"\nexit 7\n");
  chmodSync(fake, 0o755);
  const r = run(nodeExe, [wrapper, "check", "x.ts"], { env: { ...process.env, TS_SILK_BIN: fake } });
  assert.equal(r.status, 7);
  assert.equal(r.stdout, "fake check x.ts\n");
  // A TS_SILK_BIN that does not exist falls back to normal resolution.
  const fallback = run(nodeExe, [wrapper, "info"], { env: { ...process.env, TS_SILK_BIN: path.join(dir, "missing") } });
  assert.equal(fallback.status, 0);
  assert.match(fallback.stdout, /^ts-silk v/);
});

test("installed layout: wrapper resolves @ts-silk/<platform> from node_modules", () => {
  // Simulates `npm install ts-silk`: no build/ directory, the platform package beside it.
  const app = tmp("installed-app");
  const nm = path.join(app, "node_modules");
  const pkgDir = path.join(nm, "ts-silk");
  mkdirSync(path.join(pkgDir, "bin"), { recursive: true });
  copyFileSync(wrapper, path.join(pkgDir, "bin/ts-silk.mjs"));
  copyFileSync(path.join(root, "package.json"), path.join(pkgDir, "package.json"));
  cpSync(path.join(root, "dist/npm", PLATFORM_KEY), path.join(nm, "@ts-silk", PLATFORM_KEY), { recursive: true });
  const env = { ...process.env };
  delete env.TS_SILK_BIN;

  const r = run(nodeExe, [path.join(pkgDir, "bin/ts-silk.mjs"), "check", path.join(fixtures, "valid.ts")], { env, cwd: app });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.stdout.trim(), "ts-silk check: 0 errors");

  const aot = run(nodeExe, [path.join(pkgDir, "bin/ts-silk.mjs"), "aot", path.join(fixtures, "counter.vibe"), "-o", "c.wasm"], { env, cwd: app });
  assert.equal(aot.status, 0, aot.out);
  assert.ok(existsSync(path.join(app, "c.wasm")));

  // Without the platform package the wrapper explains how to fix the install and exits 1.
  rmSync(path.join(nm, "@ts-silk"), { recursive: true });
  const missing = run(nodeExe, [path.join(pkgDir, "bin/ts-silk.mjs"), "info"], { env, cwd: app });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, new RegExp(`prebuilt binary package @ts-silk/${PLATFORM_KEY} not found`));
});

// ---- 10. known gaps -----------------------------------------------------------------------------------
// Confirmed defects outside tests/e2e/. Each probe asserts nothing; it reports whether the defect
// still reproduces, so a fix shows up as "FIXED: promote to a real test".

const KNOWN_GAPS = [
  {
    name: "check: missing input prints an unhandled FileError trace instead of an `error:` line",
    stillBroken: () => /unhandled error: silk\/system\/filesystem\.FileError/.test(run(nativeBin, ["check", path.join(scratch, "nope.ts")]).out),
  },
  {
    name: "check: TS2355 false positive when try and catch both return",
    stillBroken: () => {
      const f = path.join(tmp("gap-2355"), "t.ts");
      writeFileSync(f, "export function f(n: number): number {\n  try { return n; } catch (e) { return 0; }\n}\n");
      return run(nativeBin, ["check", f]).status !== 0;
    },
  },
  ...[
    ["template literal", "const s = `a${1}b`;", "`a${1}b`"],
    ["`as` assertion", "const p = 1 as number;", "= 1"],
    ["default parameter", "function d(a: number, b: number = 2): number { return a + b; }", "b = 2"],
    ["rest parameter", "function h(...r: number[]): number { return r.length; }", "...r"],
    ["compound assignment", "let k = 0; k += 1;", "k += 1"],
    ["for loop", "for (let i = 0; i < 3; i++) {}", "for ("],
    ["for-of loop", "for (const v of [1]) {}", "for (const v of"],
    ["typeof", "const t = typeof 1;", "typeof 1"],
    ["class", "class K { n = 1; }", "class K"],
    ["enum", "enum C { A }", "C"],
    ["switch", "switch (1) { default: }", "switch"],
    ["try/catch", "try { } catch (e) { }", "try"],
    ["object spread", "const o = { ...{ b: 2 } };", "...{"],
    ["object method", "const o = { m() { return 1; } };", "m()"],
  ].map(([what, src, needle]) => ({
    name: `emit: drops or corrupts ${what} (exit 0)`,
    stillBroken: () => {
      const f = path.join(tmp(`gap-emit-${what.replace(/\W+/g, "-")}`), "t.ts");
      writeFileSync(f, src + "\n");
      const r = run(nativeBin, ["emit", f]);
      return r.status === 0 && !r.stdout.includes(needle);
    },
  })),
];

// ---- runner --------------------------------------------------------------------------------------------

assert.ok(existsSync(nativeBin), `missing ${nativeBin}; run \`silk build --release\``);
assert.ok(nodeExe, "node must be on PATH");
assert.ok(bunExe, "bun must be on PATH");
console.log(`ts-silk e2e under ${thisRuntime} ${typeof Bun !== "undefined" ? Bun.version : process.version}`);
console.log(`  binary:        ${path.relative(root, nativeBin)}`);
console.log(`  wasm-validate: ${wasmValidate ?? "(not found)"}\n`);

let passed = 0;
const failures = [];
const selected = tests.filter((t) => t.name.includes(filter));
for (const t of selected) {
  const t0 = performance.now();
  try {
    await t.fn();
    passed++;
    console.log(`  ✓ ${t.name} (${Math.round(performance.now() - t0)} ms)`);
  } catch (e) {
    failures.push({ name: t.name, error: e });
    console.log(`  ✗ ${t.name}\n      ${String(e?.stack ?? e).split("\n").join("\n      ")}`);
  }
}

if (!filter) {
  console.log("\nKnown gaps (reported, not failing):");
  for (const g of KNOWN_GAPS) {
    let broken;
    try {
      broken = g.stillBroken();
    } catch (e) {
      broken = `probe error: ${e.message}`;
    }
    console.log(`  ${broken === true ? "•" : "★ FIXED: promote to a real test —"} ${g.name}${typeof broken === "string" ? ` (${broken})` : ""}`);
  }
}

rmSync(scratch, { recursive: true, force: true });
console.log(`\n${passed}/${selected.length} e2e tests passed under ${thisRuntime}`);
if (failures.length) {
  console.log(`FAILED: ${failures.map((f) => f.name).join("\n        ")}`);
  process.exit(1);
}
