# ts-silk

A TypeScript compiler and Effect.ts / VibeLang Ahead-of-Time (AOT) compiler targeting **WebAssembly bytecode**, written from scratch in [Silk](https://silklang.org/).

## Install

```sh
npm install -g ts-silk
# or run directly
npx ts-silk aot pricing.ts -o pricing.wasm
```

Prebuilt native binaries are distributed via optional platform packages (`@ts-silk/darwin-arm64`, `@ts-silk/darwin-x64`, `@ts-silk/linux-arm64`, `@ts-silk/linux-x64`, `@ts-silk/win32-x64`) cross-compiled directly by Silk.

## Quick Start

Compile an Effect.ts or VibeLang program directly to standalone `.wasm` bytecode with zero `effect` runtime imports:

```sh
ts-silk aot examples/effect-pricing/pricing.ts -o pricing.wasm
ts-silk aot examples/vibelang-fib/fib.vibe -o fib.wasm
ts-silk check examples/effect-pricing/pricing.ts
ts-silk emit examples/effect-pricing/pricing.ts
```

Run the included Effect.ts & VibeLang WebAssembly examples and benchmarks:

```sh
bun examples/run-examples.mjs
```

### Measured AOT WebAssembly Output (Apple Silicon)

| Example | Emitted `.wasm` | Throughput (1M ops) |
| --- | ---: | ---: |
| `examples/effect-pricing/pricing.ts` (`computeTotal`: `Effect.gen` + `Layer.succeed` + `Effect.succeed`) | **460 bytes** | **24.3 ns/op** |
| `examples/effect-pricing/pricing.ts` (`deepChain(20)`: 20-deep recursive `Effect.gen`) | **460 bytes** | **31.0 ns/op** |
| `examples/vibelang-fib/fib.vibe` (`scaledFib`: VibeLang `throw` + `Service` + loop) | **296 bytes** | — |

## Architecture (3 Phases)

1. **Phase 1 — Verbatim Go-Style Port (`phase-1-go-port`)**
   Direct port of `microsoft/typescript-go` packages into Silk: `src/stringutil/`, `src/core/`, `src/tspath/`, `src/jsnum/`, `src/ast/` (all 352 `Kind` values + bitmasks + arena), `src/scanner/`, `src/parser/`, `src/binder/`, `src/checker/`, and `src/printer/`.
2. **Phase 2 — Idiomatic Silk (`phase-2-idiomatic-silk`)**
   Algebraic `union Type` with exhaustive `match`, `service`-injected `SourceHost` and `DiagnosticSink`, explicit `!` / `?` effect rows, and bump `Arena` allocation in `src/silk_ts/`.
3. **Phase 3 — Effect.ts & VibeLang AOT-to-Wasm (`phase-3-aot-wasm`)**
   Six-stage Bun-style AOT pipeline (`Scan -> Link -> Plan -> Walk -> Emit -> Image`) in `src/aot/` with VibeLang-style Effect elimination:
   - Eliminates `Effect.gen` / fiber trampolines into straight-line Wasm instructions.
   - Promotes closed-world `Layer.succeed` / `Effect.provideService` to fixed Wasm globals (`$AppEnv`).
   - Lowers `Effect.fail` / `throw` / `Effect.catchAll` to zero-allocation `$err_tag`/`$err_val` Wasm globals.
   - Lowers `Effect.scoped` to deterministic scope-depth tracking.
   - Encodes spec-compliant WebAssembly 1.0 binaries directly in `src/aot/wasm_encoder.silk`.

## Development, CI & Upstream TypeScript Sync

```sh
silk check                    # Type-check & borrow-check all Silk modules
silk test                     # Run all Phase 1, 2, 3 Silk unit tests
silk build --release          # Build native release binary
bun scripts/pack-npm.mjs      # Stage platform NPM package
bun scripts/sync-typescript.mjs # Check upstream typescript-go commits since UPSTREAM_TSGO_COMMIT
```

- **Smithers CI:** Targets live in `PACKAGE.ts` and `WORKSPACE.ts`; GitHub Actions live in `.github/workflows/`.
- **TypeScript Rebase Workflow:** `UPSTREAM_TSGO_COMMIT` pins the synced `microsoft/typescript-go` SHA. `.smithers/workflows/sync-typescript.tsx` and `.github/workflows/sync-typescript.yml` inspect commits since that SHA, map changed Go files to Silk modules, port deltas, and verify with `silk test` + Wasm examples.
