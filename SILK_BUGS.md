# Silk compiler and stdlib gaps hit by ts-silk

Each entry has a minimal, self-contained reproduction. Toolchain: `silk v0.1.0-dev.119+69cd26ea5991`.

## 1. No two-phase borrow for `self.method(self.copyField)` (OWN0011)

Passing a `Copy` field of `self` as an argument to a `&mut self` method is rejected, even
though the argument is evaluated to a value before the call activates the mutable borrow.
Rust accepts the equivalent through two-phase borrows (`vec.push(vec.len())`).

```silk
import silk.core.ownership { Copy }

struct Holder {
  current: u32,
}

impl Holder {
  fn take(self: &mut Self, v: u32) -> () {
    self.current = v
  }

  fn repro(self: &mut Self) -> () {
    self.take(self.current)
  }
}
```

```
error[OWN0011] Reading `self.current` while a borrow of it is still in use; use that borrow for the last time before this
```

## 2. Assignment through an index of a call result (SEM0036)

```silk
import silk.collections.list { List }
import silk.core.ownership { Copy }

struct Item {
  value: u32,
}

impl Copy for Item {}

fn repro(items: &mut List<Item>) -> () {
  List<Item>.asMutSlice(items)[0].value = 1
}
```

```
error[SEM0036] Assignment requires a writable binding, field, or indexed place
```

Binding the slice first (`let slice = List<Item>.asMutSlice(items); slice[0].value = 1`) compiles.

## 3. ICE: `match` on an effectful call missing `run` (upstream `silk-lang/silk#2951`)

- Found by: lane `scanner-full` (`src/stringutil/util.silk`)
- Upstream: same shape as open issue `silk-lang/silk#2951`

```silk
import silk.core.result { Result }
import silk.mem.allocator { Allocator, OutOfMemoryError }
import silk.text.string { String, InvalidUtf8 }

effect fn copy(bytes: &[u8]) -> String ! OutOfMemoryError ? &mut Allocator {
  let mut result = String.make()
  match String.copyUtf8(bytes) { // ICE: internal compiler error[Undetermined]
    Result<String, InvalidUtf8>.Success { value } => { result = move value }
    Result<String, InvalidUtf8>.Failure { error: _ } => {}
  }
  return move result
}
```

---

# Silk bugs hit while building ts-silk

Each entry gives the toolchain version, the symptom, how to reproduce it, and its status upstream
(`silk-lang/silk`).

## 1. `silk build` fails with a bare `silk: invalid module path` on a stale build directory

- **Toolchain:** `silk v0.1.0-dev.119+69cd26ea5991`, `aarch64-apple-darwin`.
- **Found by:** lane `checker-full`, while rewriting `src/checker/checker.silk`.
- **Status:** not reported upstream. No minimal reproduction yet (see below).

### Symptom

`silk build` and `silk run` stop after the `check` phase:

```
Compiling ts-silk (aarch64-apple-darwin, dev)
  load      451 modules, 22 in package        0.02s
  cache     1,181 checks reused, 197 stale    0.15s
  check     22 modules                        0.07s
silk: invalid module path
error: the compiler rejected the compilation request
```

No file, line, or diagnostic code is printed. In the same directory, at the same moment,
`silk check` reports no errors and `silk test` compiles the same modules and passes.
`silk clean` followed by `silk build` succeeds with no source change, so the sources are valid and
the incremental state in `build/` is what the compiler rejects.

### What led to it

1. In a checkout whose `build/` came from `silk check` and `silk test` at commit `4063b38`.
2. Add a module `src/checker/types.silk` and replace `src/checker/checker.silk` (714 lines) with a
   rewrite (about 5,000 lines) over many edit-and-`silk check` cycles. Several intermediate states
   had parse errors (`param` and `fail` used as identifiers) and unused-import warnings.
3. Run `silk run --ignore-warnings -- check file.ts` or `silk build --ignore-warnings`.

### Reproduction attempts

Three attempts to reproduce from a clean `git archive` of `4063b38` did not fail:

1. `silk build`, overlay the final checker files, `silk build`.
2. `silk check`, `silk test`, overlay the final files plus an unused import, `silk check`,
   `silk build --ignore-warnings`.
3. `silk check`, `silk test`, then replay three intermediate checker states with `silk check`
   between them, then `silk run --ignore-warnings`.

The trigger is therefore some longer sequence of incremental states, not the final sources.

### Where the message comes from

`compiler/src/semantic/BodyDriver.silk`, `authoredRequestSpan`: a root request has no operand span,
so the function looks up the declaration's header to anchor a canonicalization rejection. When the
lookup finds no header it fails with `InvalidModulePath`, which `compiler/src/main.silk` prints as
the bare line above. Two defects follow from that reading:

- A cached fact refers to a declaration identity that the current sources no longer have, so
  cache invalidation missed an edit.
- The real rejection (`RejectionCode.Undetermined`) is replaced by a message with no location.

### Workaround used

`silk clean`, then build again.
