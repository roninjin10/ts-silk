# ts-silk AOT examples

`ts-silk aot <file> -o <out.wasm>` compiles Effect.ts and VibeLang-style programs to a standalone
WebAssembly module with no runtime library and no imports.

```sh
silk build --release && bun examples/run-examples.mjs
```

| Example | Covers |
| --- | --- |
| `effect-pricing/pricing.ts` | `Effect.gen`, services, `catchAll`, `catchTag`, `provideService`, structs, `acquireRelease` + `scoped`, closures, `f64`, strings, benchmarks B1b, B1c, B2, B3, B4 |
| `vibelang-fib/fib.vibe` | `error` declarations, `effect function`, `throw`, `try`/`catch`, rethrow, `provideService`, `scoped`, `while`/`break`/`continue`, recursion |
| `effect-edge-cases/edge.ts` | failing handlers and finalizers, scopes in loops and across recursion, traps, module closures |
| `effect-edge-cases/review.ts`, `closure-param.ts` | Regression cases from the first review: shadowed names, failing call arguments, callbacks held in variables, struct layout selection, `f64` result typing |
| `effect-edge-cases/review-cases.mjs` | Regression cases from the second review, one program each: 14 that must return exact values and 16 that the compiler must refuse with a diagnostic |

`run-examples.mjs` asserts every result, the pending error tag, and the finalizer-stack depth. Each
benchmark checksum must equal a plain-JavaScript reference.

## Pipeline

```
Scan ──► Link ──► Plan ──► Walk ──► Emit ──► Image
facts    facts    compiler compiler encoder  compiler
```

| Stage | Module | Work |
| --- | --- | --- |
| Scan | `src/aot/facts.silk` | Function summaries, error tags, service slots, struct layouts, module globals, static data, call edges |
| Link | `src/aot/facts.silk` | Fixed point over call edges: escaping error tags (`CanFail`), required services (`UsesEnv`), `UsesScope`, `Pure` / `SyncFail` tier |
| Plan | `src/aot/compiler.silk` | Globals, memory layout, function indices, closure table |
| Walk | `src/aot/compiler.silk` | AST to Wasm instructions; folding, dead branches, scalar replacement, check elision |
| Emit | `src/aot/wasm_encoder.silk` | Binary sections: Type, Function, Table, Memory, Global, Export, Element, Code, Data, `name` |
| Image | `src/aot/compiler.silk` | Tag and service name tables, runtime helpers, ABI exports |

Each call edge carries the error tags and services that escape the caller at that call site.
`catchAll` and `try`/`catch` clear every tag, `catchTag` clears one, `provideService` clears one
service, and `scoped` clears scope use. Link uses the result three ways:

- A call to a function that cannot fail gets no `$err_tag` test.
- A `catchTag` for a tag the callee cannot raise is removed; so is a `provideService` for a service
  the callee never reads, and a `scoped` around code that registers no finalizer. The first two
  apply only when the call's arguments are literals, bindings, field loads, or arithmetic on them,
  because the callee's facts do not cover what its arguments do.
- An exported function that can leave finalizers pending is exported through a root-scope wrapper.

Closure calls are closed-world too. The module has no imports, so every `call_indirect` target is a
lifted lambda or a function used as a value. Link keeps one closure node holding the union of their
facts, and each closure call is an edge to it. A closure call needs no `$err_tag` test when no
closure in the program can fail.

## Runtime ABI v2

Values are `i64` (integers, booleans, pointers) or `f64`. A value is `f64` when it is annotated
`f64`, comes from a float literal, or is arithmetic on one. Integer `/` truncates and traps on zero.

An `i64` widens to `f64` implicitly. An `f64` never narrows to `i64` implicitly: assigning,
returning, or passing an `f64` where an integer is declared is a compile diagnostic. `Math.trunc`,
`Math.floor`, `Math.ceil`, and `Math.round` are the explicit conversions and return an `i64`.

| Global | Type | Meaning |
| --- | --- | --- |
| `$err_tag` | `i32` | `0`, or the tag id `1..N` of the pending typed failure |
| `$err_val` | `i64` | Failure payload; defined only while `$err_tag != 0` |
| `$heap_ptr` | `i32` | Bump allocator cursor |
| `$scope_sp` | `i32` | Top of the finalizer stack |
| one per service | `i64` or `f64` | Promoted `Layer.succeed` value (`$AppEnv`); `f64` when the value is a float constant |
| one per module `let` / `const` | `i64` or `f64` | Module state |

Linear memory:

```
0        16                 scopeBase                4096 (heap base)
├────────┼──────────────────┼────────────────────────┼──────────────────────►
│ null   │ static data      │ finalizer stack        │ bump heap
│ guard  │ strings, service │ [closure i64][res i64] │ structs, closure records
│        │ objects, closure │ grows up, 16 B / entry │ grows with memory.grow
│        │ records, names   │                        │
```

The heap base is 4096. It moves up in 4096-byte steps only when static data leaves less than 2048
bytes for the finalizer stack.

| Record | Layout |
| --- | --- |
| Struct | 8 bytes per field at `index * 8`; `i64` or `f64`. A literal takes the layout of its annotation when one fits, else the first layout with the same field names and nested layouts |
| String | `[u32 byteLength][utf8 bytes]`; equal literals share one record |
| Closure | `[i64 tableSlot][captured values...]`; called as `(closure, a0, a1, a2, a3) -> i64` with `call_indirect`, missing arguments padded with 0 |

Exports:

| Export | Result |
| --- | --- |
| `memory` | Linear memory |
| `__ts_silk_err_tag()` / `__ts_silk_err_val()` | Pending failure after a call |
| `__ts_silk_err_tag_count()` / `__ts_silk_err_tag_name(id)` | Tag registry; the name is a string record address |
| `__ts_silk_service_count()` / `__ts_silk_service_name(slot)` | Service registry |
| `__ts_silk_scope_depth()` | Pending finalizers; `0` between calls |
| `__ts_silk_alloc(size)` | Bump allocation, 8-byte aligned |
| `__ts_silk_heap_base()` / `__ts_silk_heap_ptr()` / `__ts_silk_heap_reset()` | Heap bounds; reset frees every heap object |

A construct the compiler cannot lower becomes an `unreachable` trap, and its message is written to
the `ts-silk.diagnostics` custom section. `ts-silk aot` still writes the module, prints each
diagnostic as `error: ...`, and exits 1. `run-examples.mjs` fails when that section is present.

## Lowering

| Source | Wasm |
| --- | --- |
| `Effect.gen(function* () { ... })`, `yield*`, `Effect.succeed`, `Effect.sync` | The body, inline |
| `yield* Service` | `global.get` |
| `Effect.fail(x)`, `throw x` | Set `$err_val` and `$err_tag`, branch to the nearest handler or return |
| `Effect.catchTag(eff, "Tag", h)` | `global.get $err_tag; i32.const id; i32.eq; if`; other tags keep propagating |
| `Effect.catchAll(eff, h)`, `try { } catch (e) { }` | `global.get $err_tag; if` |
| `Effect.provideService(eff, S, v)` | Save the global, set it, run, restore on both paths |
| `Effect.acquireRelease(acquire, release)` | Push `[release closure][resource]` on the finalizer stack |
| `Effect.scoped(eff)` | Mark `$scope_sp`, run, then pop and `call_indirect` each finalizer, newest first, on success and on failure |
| `{ a: 1, b: 2 }` | Bump allocation + one store per field; locals when the object does not escape |
| `obj.field` | `i64.load` / `f64.load` at a fixed offset |
| `(x) => ...` | Lifted function + closure record; captures are copied by value |

Fail sites pick the tag: `new Tag(payload)`, `Tag(payload)` for a declared `error Tag`,
`{ _tag: "Tag", ... }`, or `"Tag"`. A struct value whose layout has a `_tag` field raises the tag
stored in that field. Any other operand uses the `Error` tag with the value as payload.

## Limits

- The parser is the full typescript-go port, so everything parses; the compiler lowers a subset.
  `for`, classes, template substitutions, postfix `++`, `try` / `finally`, labeled `break` /
  `continue`, and VibeLang's `try f()`, `catch (e) => match`, and `service` blocks are compile
  diagnostics.
- `yield*` is valid only inside `Effect.gen(function* () { ... })`, as in TypeScript.
- Effects run eagerly in direct style. An effect stored in a variable has already run.
- Closures capture by value. Capturing a variable that is reassigned anywhere is a compile
  diagnostic.
- Closure parameters and results are `i64`, and a closure takes at most 4 arguments. An `f64`
  crossing a closure boundary is a compile diagnostic. Inlined lambdas (handlers, mappers,
  `Effect.gen`, `Effect.sync`) keep `f64`.
- A catch handler is called when it is a lambda, a function name, or a binding initialized from
  one. Any other handler expression is the fallback value itself.
- A name declared anywhere in a function counts as possibly shadowed throughout it, so Link keeps
  both readings.
- A struct field is `f64` only when an interface declares it `f64` or a literal initializes it with
  a float constant.
- Struct layouts are fixed per interface. A value of one layout cannot stand in for another, so
  structural subtyping between interfaces is a compile diagnostic when both layouts are known.
- `null` and `undefined` are 0. `??` is a compile diagnostic.
- Strings are interned literals: `===` and `!==` compare them. Concatenation and ordering are
  compile diagnostics.
- Bitwise operators work on 64 bits: `x | 0` and `x >>> 0` do not wrap to 32 bits.
- `i64.MIN / -1` traps.
- A default parameter value must be a compile-time constant.
- Only top-level declarations are compiled. Any other top-level statement is a compile diagnostic.
- An unqualified intrinsic (`succeed(x)`, `scoped(e)`) is recognized only when the file declares no
  binding with one of those names. `Effect.succeed(x)` always is.
- A finalizer reads services as they are when its scope closes, not as they were when it was
  registered.
- A field access on a value of unknown layout compiles only when every layout that has the field
  agrees on its offset and type.
- A failure raised by a finalizer is discarded.
- The finalizer stack holds at least 128 entries and traps on overflow.
- The heap is a bump allocator. The host frees it with `__ts_silk_heap_reset()`.
