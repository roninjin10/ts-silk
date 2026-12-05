# Formal verification

ts-silk verifies its AOT-to-Wasm compiler in three layers. Layer 1 exists today: four Z3 proofs
of the runtime ABI and the Link optimizer, gated by seeded-bug mutation testing.

```sh
bun proofs/verify.mjs            # needs z3 on PATH (or Z3=/path/to/z3); about 3 seconds
bun proofs/verify.mjs --models   # also print each full Z3 counterexample
```

Current result: 32 obligations `unsat`, 37 premise checks `sat`, 36 of 36 seeded bugs refuted.

## What Silk proves, and what it does not

The compiler is written in Silk. Silk's type checker proves three classes of property about the
compiler's own code on every `silk check`:

| Silk proves at compile time | Reference (`silk/reference/`) | What it buys ts-silk |
| --- | --- | --- |
| Ownership and borrowing: one owner, no use after move, no aliased `&mut` | `ownership-and-borrowing.md` | No use-after-free or double free in the compiler's arenas, lists, and byte buffers |
| Lifetimes: a view never outlives its storage | `lifetimes.md` | `SourceFile<'_>` node text and slices stay valid while emitted code refers to them |
| Effect rows `Effect<A ! E ? R>`: typed failures and required capabilities | `effect-contracts.md`, `typed-failures.md`, `requirements-and-services.md` | Every `OutOfMemoryError` is handled or declared; every allocation names its `&mut Allocator` |

Silk does not have SMT-backed contracts. There is no `requires` / `ensures`, no loop invariant,
no refinement type, and no Hoare-logic verifier. Silk therefore cannot state, let alone prove:

- that the Wasm the compiler emits means the same thing as the Effect program it read;
- that `$scope_close` releases finalizers in LIFO order;
- that an elided `$err_tag` check never hides a failure.

Those are functional-correctness properties of the generated code. Silk makes the compiler memory
safe and effect safe; it says nothing about whether the compiler is right. The three layers below
cover that gap outside the language.

## Roadmap

```
            proves                              about                       status
Layer 1     Z3 SMT proofs + bug-seeding gate    a model of the ABI and      done: proofs/
            (all inputs, by induction)          the Link optimizer
Layer 2     translation validation,             each compiled module's      planned
            Alive2-style Wasm IR equivalence    actual output
Layer 3     differential fuzzing +              the real compiler on        in progress: tests/fuzz/,
            wasm-validate                       generated programs          wasm-validate, 575 assertions
```

Each layer closes the gap the layer above leaves open. Layer 1 proves the design for every input
but trusts that the model matches `compiler.silk`. Layer 2 checks the real output of each
compilation but only for the module at hand. Layer 3 runs the real binary and finds what no model
anticipated.

### Layer 1: Z3 proofs of the ABI and the optimizer

Each `proofs/*.smt2` file transcribes the emitted Wasm sequence from `src/aot/compiler.silk` and
`src/aot/facts.silk` into SMT-LIB2 and proves it against the Effect semantics.

| Theorem | File | Statement |
| --- | --- | --- |
| 1 | `error_slot_abi.smt2` | The `$err_tag` / `$err_val` globals bisimulate `Exit<A, E>` under `Effect.succeed`, `Effect.fail`, `yield*`, `catchTag` (selective dispatch), `catchAll`, and re-raise. No stale tag survives a handled failure or a host call. The representation uses two globals and the result slot: no allocation. |
| 2 | `scope_lifo_unwinding.smt2` | `$scope_push` never writes outside `[scopeBase, scopeLimit)` and traps exactly when the stack is full (capacity is at least 128 entries). `$scope_close(mark)` releases every entry above the mark exactly once, newest first, restores `$scope_sp` to the mark, and keeps the pending failure. `Effect.scoped` closes on normal return and on typed failure. |
| 3 | `service_env_scoping.smt2` | Service globals alias no other global. `Layer.succeed` binds one slot. `Effect.provideService` shows the body `Env[S := v]` and restores every slot's exact prior value on normal return and on typed failure, including nested and shadowing provides. |
| 4 | `link_fixed_point_soundness.smt2` | Any post-fixed point of the `errSet` equations contains every tag that can escape a function, and `link()` returns one. So dropping the `$err_tag` check when `errSet[callee] == 0`, dropping a `catchTag` handler when `(errSet & tagBit(tag)) == 0`, and dropping the post-catch check for a sole tag all preserve behavior. |

Three gates keep the proofs honest:

1. **ABI pin.** `verify.mjs` reads `GLOBAL_ERR_TAG`, `GLOBAL_ERR_VAL`, `GLOBAL_HEAP_PTR`,
   `GLOBAL_SCOPE_SP`, `GLOBAL_ENV_BASE`, `SCOPE_ENTRY_BYTES`, `SCOPE_STACK_MIN_BYTES`, and
   `MASK_ALL` from `src/aot` and fails when a proof uses a different value.
2. **Non-vacuity.** Every obligation follows a `premise` check that must be `sat`. Contradictory
   hypotheses would make an obligation trivially `unsat`; the premise check rules that out.
3. **Mutation testing.** Each model is split into `; BEGIN x` .. `; END x` blocks, one per emitted
   instruction group. `verify.mjs` rewrites one block per seeded bug and requires Z3 to answer
   `sat` with a counterexample for a named obligation. Every block must be hit. A proof that
   survives its own model being wrong proves nothing.

Seeded bugs include: `catchTag` forgets to clear `$err_tag`; `catchTag` catches the wrong tag;
missing `failCheck` after `yield*`; FIFO release; `$scope_close` skipped on failure; missing
`$scope_push` overflow check; `$AppEnv` not restored on failure; slot saved after the override;
`errSet` elision that looks at one bit; sole-tag elision that ignores ids sharing bit 63.

Example counterexample, for "Effect.scoped skips `$scope_close` on typed failure":

```
2.6-scoped-restores-sp-on-both-paths: sat  tagb=13 spb=2064 spc=2048 nb=1
```

The body fails with tag 13 holding one finalizer; `$scope_sp` stays at 2064 instead of 2048.

Proof technique. Unbounded behavior is proved by induction, with Z3 discharging each case:
`$scope_close` by a loop invariant (entry, step, exit), `errSet` soundness by induction on the
derivation that a tag escapes (base rule, call-edge rule). Quantified invariants are checked at
Skolem indices, so every query is quantifier free and Z3 decides it.

What Layer 1 assumes:

- The SMT model matches the Silk emitter. The ABI pin checks constants only; instruction order is
  transcribed by hand. Layer 2 removes this assumption.
- A finalizer returns with `$scope_sp` where it found it and writes no cell below it.
- A `provideService` body returns with every service global as it found it (the induction
  hypothesis of Theorem 3; Theorem 3 itself is the inductive step).
- Traps and Wasm semantics are as the spec defines. The Wasm engine is trusted.

Not yet covered by a theorem: dead-`provideService` elimination through `envSet`, scope elision
through `usesScope`, the bump allocator, closure conversion, and struct layout.

### Layer 2: per-module translation validation

Plan: for each compiled function, emit the Wasm IR next to a reference lowering that applies no
Link optimization (every `failCheck` kept, every handler kept, every `provideService` saved and
restored). Symbolically execute both over the same initial globals and memory and ask Z3 whether
any input makes `$err_tag`, `$err_val`, the result, `$scope_sp`, or a service global differ. This
is the Alive2 approach applied to Wasm: it validates each run of the optimizer instead of proving
the optimizer once. It replaces Layer 1's hand transcription with the bytes the compiler wrote.

Scope of the first version: loop-free function bodies, calls summarized by `errSet` / `envSet`
(the contract Theorem 4 proves sound), bounded unrolling for `$scope_close`.

### Layer 3: differential fuzzing and wasm-validate

Today: `bun examples/run-examples.mjs` runs 575 Wasm assertions and `wasm-validate` on every
emitted module, and `scripts/diff-oracle.mjs` compares the front end against upstream tsgo.

`tests/fuzz/fuzz-aot-wasm.mjs` (owned by the fuzzing lane) generates random Effect.ts and VibeLang
programs, compiles them, validates the binary, and compares the result, `$err_tag`, `$err_val`,
finalizer-stack depth, and cleanup counters against an independent reference evaluator. Those are
the observables Theorems 1 and 2 are stated over, so a divergence there points at either a
compiler bug or a wrong Layer 1 model.

Rule: every divergence becomes a minimized regression test and, when it exposes a modelling gap, a
new obligation in Layer 1.

## Adding a proof obligation

1. Put the emitted instruction group in a `; BEGIN name` .. `; END name` block as a `define-fun`.
2. Add a `premise` check (`sat`) and an `obligation` check (`unsat`), each announced by
   `(echo "@check <kind> <id> <expect>")` on the line before `(check-sat)`.
3. Add at least one entry to `MUTATIONS` in `proofs/verify.mjs` that breaks the block and names
   the obligation Z3 must refute.
4. Run `bun proofs/verify.mjs`.
