# ts-silk

A TypeScript compiler and Effect.ts / VibeLang Ahead-of-Time (AOT) compiler targeting **WebAssembly bytecode**, written in [Silk](https://silklang.org/) (**36,123 LOC** across 31 Silk modules).

## Install

```sh
npm install -g ts-silk
```

The pricing example lives in the repository. To try it with `npx`, start in a directory where you can create a new checkout.

```sh
git clone https://github.com/roninjin10/ts-silk.git
cd ts-silk
npx ts-silk aot examples/effect-pricing/pricing.ts -o pricing.wasm
```

Prebuilt native binaries are distributed via optional platform packages (`@ts-silk/darwin-arm64`, `@ts-silk/darwin-x64`, `@ts-silk/linux-arm64`, `@ts-silk/linux-x64`, `@ts-silk/win32-x64`) cross-compiled directly by Silk.

## Quick Start

```sh
ts-silk aot examples/effect-pricing/pricing.ts -o pricing.wasm
ts-silk aot examples/vibelang-fib/fib.vibe -o fib.wasm
ts-silk check tests/e2e/fixtures/emit.ts
ts-silk emit tests/e2e/fixtures/emit.ts
ts-silk emit tests/e2e/fixtures/emit.ts -o example.mjs
```

Run the commands from the repository root. The WebAssembly exports return `115n` for `safeTotal(100n)` and `55n` for `fib(10n)`. The pricing source uses Effect constructs that the separate type checker currently rejects. Use the smaller TypeScript fixture for `check` and `emit`. Its emitted module exports `greet("reader")`, which returns `"hello reader"`.

`emit` writes JavaScript to stdout by default. Use `-o` to save it to a file. A syntax error stops emission before the destination is opened.

The [quick start test](tests/e2e/quick-start.test.mjs) runs these five commands through the CLI wrapper, instantiates both Wasm modules and imports the JavaScript. The [end-to-end suite](tests/e2e/e2e.test.mjs) also checks that a syntax error leaves a pre-existing file intact. Its separate known-gap report includes cases where `emit` exits successfully but loses code, including loops and classes. Check your generated JavaScript before using it.

Run the Effect.ts & VibeLang WebAssembly test suite (575 assertions, `wasm-validate`, and benchmarks):

```sh
bun examples/run-examples.mjs
```

### Compiler latency

Run `silk build --release` with the Silk version in `silk.toml`, then `bun run bench`.
This times the native `aot` command from process launch through writing a fresh Wasm file
for the pricing and Fibonacci examples. Each module must instantiate without compiler
diagnostics, pass success and error cases, and match the first build byte for byte.
Validation, temporary file cleanup and the release build are outside the timer.

The JSON reports the first invocation, then three warmups and 21 measured invocations
per example, with median and nearest-rank p95 in milliseconds. Compare repeated runs
on the same machine with matching input hashes and toolchain versions.
The table below measures execution of the compiled modules separately.

### Measured AOT WebAssembly Benchmarks (Apple Silicon, Bun)

All checksums verified bit-for-bit against JavaScript reference implementations:

| Benchmark | `ts-silk aot` (.wasm) |
| --- | ---: |
| **B1b** Request happy path (auth + parse + 2 promoted services) | **53.7 ns/op** |
| **B1c** Request typed 404 (`Effect.fail` + `Effect.catchTag`) | **47.5 ns/op** |
| **B2** `deepChain(16..23)` (recursive `Effect.gen` + service + catch) | **75.3 ns/op** |
| **B3** `errorLoop(96..103)` (tight fail/`catchTag` loop) | **249.4 ns/op** |
| **B4** `scopedOp` (`Effect.scoped` + `acquireRelease` LIFO cleanup) | **62.7 ns/op** |

## Architecture (3 Phases)

1. **Phase 1 — Verbatim Go-Style Port (`typescript-go` → Silk)**
   - **Scanner & Utils (5,900+ LOC):** `src/scanner/scanner.silk`, `src/stringutil/`, `src/jsnum/`, `src/core/`, `src/tspath/` — full ECMAScript/TypeScript/JSX/Unicode scanner (`reScanSlashToken`, `reScanGreaterThanToken`, full escape decoding, Unicode identifier tables).
   - **AST & Parser (10,400+ LOC):** `src/ast/`, `src/parser/` — full TypeScript + VibeLang parser verified with 0 parse errors on 691 real Effect, `lib.*.d.ts`, `typescript.d.ts`, and `@types/node` files.
   - **Binder & CFG (4,300+ LOC):** `src/binder/`, `src/ast/flow.silk` — full symbol tables, declaration merging, `var` hoisting, exports/imports, and `FlowNode` control-flow graph.
   - **Type Checker & Emitter (6,800+ LOC):** `src/checker/`, `src/printer/` — structural objects, generics/instantiation, control-flow narrowing, and `Effect<A, E, R>` checking (zero crashes on 1,820 real TS files).
2. **Phase 2 — Idiomatic Silk (`src/silk_ts/`)**
   Algebraic `union Type` with exhaustive `match`, `service`-injected `SourceHost` / `DiagnosticSink`, explicit `!` / `?` effect rows, and bump `Arena` allocation.
3. **Phase 3 — Effect.ts & VibeLang AOT-to-Wasm (`src/aot/`, 7,282 LOC)**
   Six-stage Bun-style pipeline (`Scan -> Link -> Plan -> Walk -> Emit -> Image`) modeled on Bun AOT and `vibelangaot`:
   - Fixed-point call-graph propagation for escaping error tags, required services, and scope usage.
   - Eliminates `Effect.gen` fiber trampolines into straight-line Wasm instructions.
   - Promotes closed-world `Layer.succeed` / `Effect.provideService` into fixed Wasm globals (`$AppEnv`).
   - Lowers `Effect.fail` / `Effect.catchTag` / `Effect.catchAll` to zero-allocation `$err_tag`/`$err_val` globals.
   - Lowers `Effect.scoped` + `Effect.acquireRelease` to a linear-memory LIFO finalizer stack running on both success and failure.
   - Direct WebAssembly 1.0 binary encoder (`src/aot/wasm_encoder.silk`) supporting linear memory, Data section, `f64`, and `Table`/`call_indirect`.

## Verification, Fuzzing & Formal Proofs

```sh
silk check                        # Type-check and borrow-check the package
silk test                         # Run the Silk unit tests
bun proofs/verify.mjs             # Z3 formal proofs: 32 obligations unsat, 36/36 seeded bugs refuted
silk build --release              # Build the local CLI before testing the examples
node --test tests/e2e/quick-start.test.mjs
bun tests/e2e/e2e.test.mjs        # E2E tests (CLI, emit, NPM, Bun+Node Wasm)
bun tests/fuzz/fuzz-aot-wasm.mjs  # Differential AOT-to-Wasm fuzzer (150 cases, 25,140 assertions, 0 divergences)
bun tests/fuzz/fuzz-parser-scanner.mjs # Adversarial parser/scanner crash fuzzer (200 inputs, 0 crashes)
bun examples/run-examples.mjs     # Run all 575 Wasm assertions + benchmarks
bun scripts/diff-oracle.mjs       # Differential check against upstream tsgo (26/26 agreed)
bun scripts/pack-npm.mjs          # Stage platform NPM binary package
bun scripts/sync-typescript.mjs   # Check upstream typescript-go commits since UPSTREAM_TSGO_COMMIT
```

- **Formal Verification Strategy:** See [docs/formal-verification.md](docs/formal-verification.md) (Silk's native ownership/effect proofs + Z3 SMT-LIB2 ABI/optimizer proofs + seeded mutation gate + translation validation roadmap).
- **Smithers CI:** `WORKSPACE.ts`, `PACKAGE.ts`, and `.github/workflows/`.
- **TypeScript Rebase Workflow:** `UPSTREAM_TSGO_COMMIT` pins the synced `microsoft/typescript-go` commit. `.smithers/workflows/sync-typescript.tsx` and `.github/workflows/sync-typescript.yml` inspect commits since that SHA, map changed Go files to Silk modules, port deltas, and verify with `silk test` + Wasm examples.
- **Upstream Silk Contributions:** Bugs/gaps hit while building `ts-silk` are tracked in `SILK_BUGS.md` and filed upstream (`silk-lang/silk#3450`, `silk-lang/silk#3451`).

Update the affected pages in the same change as a [linked test](.smithers/doc-tests.json). [Smithers dependency checks](https://github.com/smithersai/action/blob/9ffe28243c293febcd2731bfdc5abe06d56b2dc0/docs/impact.md)
