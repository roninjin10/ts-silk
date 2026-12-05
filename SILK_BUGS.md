# Silk compiler gaps hit by ts-silk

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

Impact: the Go binder passes `b.currentFlow` into `b.addAntecedent(...)`,
`b.createFlowCondition(...)`, and similar methods at ~60 call sites. The Phase 1 port reads
the field into a local first (`let h = self.currentFlow; run self.addAntecedent(label, h)`).
Same shape with a `&self` method argument (`self.declareSymbol(self.localsOf(c), ...)`)
reports OWN0010.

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

Binding the slice first compiles:

```silk
let slice = List<Item>.asMutSlice(items)
slice[0].value = 1
```

The call result is a `&mut [Item]`, so `[0].value` is a writable indexed place; the checker
only accepts it when the base is a named binding.
