# Silk compiler and stdlib bugs found while porting

Each entry has a minimal reproduction, the toolchain it was seen on, and its upstream status.

## ICE: `match` on an effectful call that is missing `run`

- Toolchain: `silk v0.1.0-dev.119+69cd26ea5991`
- Found by: lane `scanner-full` (`src/stringutil/util.silk`)
- Upstream: same shape as silk-lang/silk#2951 ("Internal compiler error on `match Effect.result(call)` without `run`"), which is open.

`silk check` reports `internal compiler error[Undetermined]` instead of the diagnostic that says the
effect call needs `run`:

```silk
import silk.core.result { Result }
import silk.mem.allocator { Allocator, OutOfMemoryError }
import silk.text.string { String, InvalidUtf8 }

effect fn copy(bytes: &[u8]) -> String ! OutOfMemoryError ? &mut Allocator {
  let mut result = String.make()
  match String.copyUtf8(bytes) {          // ICE here; `match run String.copyUtf8(bytes)` compiles
    Result<String, InvalidUtf8>.Success { value } => { result = move value }
    Result<String, InvalidUtf8>.Failure { error: _ } => {}
  }
  return move result
}

pub fn main() -> i32 { return 0 }
```

Expected: an ordinary diagnostic pointing at the call that is missing `run`.
Our code is correct with `run`; no workaround was needed.
