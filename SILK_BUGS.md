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
