# ts-silk: TypeScript Compiler & Effect.ts AOT-to-Wasm Compiler in Silk

## Vision

Build a full TypeScript compiler and Effect.ts Ahead-of-Time (AOT) compiler targeting WebAssembly bytecode in [Silk](https://silklang.org/), in three disciplined phases:

1. **Phase 1 — Verbatim Go-Style Port (`typescript-go` -> Silk)**
   Port upstream `typescript-go` (from `~/effect-tsgo/typescript-go`) into Silk faithfully, preserving package boundaries, file names, type names, enum values, flag bitmasks, and control flow as closely as Silk's ownership/effect rules allow ("idiomatic Go written in Silk"). Differential-test every layer against `typescript-go`.
2. **Phase 2 — Idiomatic Silk Rewrite**
   Re-architect the working compiler into truly idiomatic Silk:
   - Explicit typed effect rows (`! DiagnosticError | OutOfMemoryError`, `? &Vfs`, `? &mut Allocator`)
   - Typed `union` sum types for AST nodes, symbols, types, and IR instead of Go interface/base-struct downcasting
   - Zero-copy borrowed views (`string<'src>`) and arena-scoped typed handles (`NodeId`, `SymbolId`, `TypeId`)
   - `service`-injected host abstractions (VFS, ModuleResolver, Clock, DiagnosticSink) and Silk structured concurrency for parallel file parsing/checking
3. **Phase 3 — Bun-Style Effect.ts AOT Compiler Targeting WebAssembly**
   Implement a from-scratch whole-program AOT compiler in Silk modeled on **Bun's 6-stage AOT pipeline** (`Scan -> Link -> Plan -> Walk -> Emit -> Image`, cf. `oven-sh/bun` + `oven-sh/WebKit/Source/JavaScriptCore/aot/`) combined with **VibeLang's Effect-aware elimination & lowering** (cf. `~/vibelang/typescript/tsc/internal/vibelangaot/` and `~/vibelang/docs/research/bun-aot-effect-elimination.md`), emitting **WebAssembly bytecode** (`.wasm`) directly:
   - **Stage 1 — Scan:** Parallel per-function thin summaries (allocations, property accesses, calls, Effect ops, service reads, scope/acquireRelease, escapes).
   - **Stage 2 — Link:** Whole-program points-to analysis, call graph, `Effect<A, E, R>` tier classification (`Pure`, `SyncFail`, `Async`), closed-world `Context.Service` / `Layer.succeed` resolution, discriminated union tagged-maker discovery.
   - **Stage 3 — Plan:** Fixed struct layouts (linear memory / WasmGC), unboxed value representations (`i32`, `i64`, `f64`, tagged error-union multi-value returns), direct calling conventions, promoted service env slots, non-suspending coroutine / Effect-gen state machines.
   - **Stage 4 — Walk:** Inlining, escape analysis, scalar replacement, Effect trampoline elimination (0 `effect` runtime imports in compiled code), `scoped`/`acquireRelease` deterministic unwinding, discriminated union switch lowering, dead-code sweep.
   - **Stage 5 — Emit:** Direct WebAssembly binary encoder (`wasm/encoder.silk`) emitting Wasm sections (Type, Import, Function, Table, Memory, Global, Export, Code, Data) with multi-value returns, tail calls (`return_call`), and SIMD where beneficial.
   - **Stage 6 — Image:** Linked standalone `.wasm` module + minimal Wasm host runtime shim (and WASI / JS bridge), verified differentially against Effect 4 on Bun/Node.

## Upstream Silk Contributor Policy

Julia (Silk's creator) is a friend — treat `silk-lang/silk` (`~/silk`) as a first-class upstream we contribute to:
- **Never work around compiler or stdlib bugs.** If we hit a bug, missing stdlib primitive, ICE, or borrow-checker issue in Silk:
  1. Minimize a clean repro.
  2. File a clear GitHub issue on `silk-lang/silk` explicitly noting we are an AI agent working on `ts-silk`.
  3. Fix it cleanly in `~/silk` (following `~/silk/AGENTS.md` and green-field policy), run preflight/tests, and open a thoughtful PR.

## Phase 1 Package Port Order (Bottom-Up DAG)

Mirrors `~/effect-tsgo/typescript-go/internal/`:

| Tier | Package | Go LOC | Silk Module | Status |
| --- | --- | ---: | --- | --- |
| 0 | `stringutil` | 5,564 | `src/stringutil/` | Starting |
| 0 | `core` (primitives, flags, text span, line map, bitsets) | 2,746 | `src/core/` | Starting |
| 0 | `collections` | 840 | `src/collections/` | Pending |
| 1 | `tspath` | 1,435 | `src/tspath/` | Pending |
| 1 | `jsnum` | 584 | `src/jsnum/` | Pending |
| 2 | `diagnostics` | 9,423 | `src/diagnostics/` | Pending |
| 3 | `ast` (`Kind`, flags, `Node`, `NodeArena`, `SourceFile`, `Symbol`, `FlowNode`) | 20,878 | `src/ast/` | Starting |
| 4 | `scanner` (full TS/JS/JSX/RegExp lexer) | 4,256 | `src/scanner/` | Starting |
| 5 | `parser` (full TS/JS/JSX/JSDoc recursive-descent parser) | 9,040 | `src/parser/` | Pending |
| 6 | `binder` (symbol tables, control flow graph, scopes) | 3,533 | `src/binder/` | Pending |
| 7 | `tsoptions` + `vfs` + `module` + `modulespecifiers` | 14,372 | `src/tsoptions/`, `src/vfs/`, `src/module/` | Pending |
| 8 | `checker` (full TypeScript type checker) | 60,269 | `src/checker/` | Pending |
| 9 | `transformers` + `printer` + `sourcemap` | 36,808 | `src/transformers/`, `src/printer/` | Pending |
| 10 | `compiler` + `execute` (Program, Host, CLI `tsc`) | 15,276 | `src/compiler/`, `src/execute/` | Pending |

## Verification Strategy

1. **Unit tests in Silk (`silk test`)** for every ported package, mirroring `*_test.go`.
2. **Differential oracle tests** comparing `ts-silk` outputs (token streams, AST dumps, bound symbols, diagnostics, emitted JS) against `~/effect-tsgo/typescript-go` on the TypeScript conformance corpus.
3. **Phase 3 differential & perf benchmarks** comparing compiled `.wasm` outputs against vanilla Effect 4 (bit-for-bit identical results, startup latency, binary size, ns/op).
