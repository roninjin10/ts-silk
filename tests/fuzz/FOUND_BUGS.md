# Bugs found by the Tier 2 fuzzers

Found on 2026-12-05 against `build/aarch64-apple-darwin/release/ts-silk` (sha256 `7cf20f5638b77923…`),
with `/tmp/tsgo-oracle` as the reference. Each repro below was run by hand and its output copied.

| # | Bug | Found by | Severity |
| --- | --- | --- | --- |
| 1 | Deep nesting overflows the native stack: `SIGSEGV` in `check` and `emit` | `fuzz-parser-scanner.mjs` | Crash |
| 2 | `check` exits 0 on scanner errors (unterminated literals, bad numeric literals) | `fuzz-parser-scanner.mjs` | Wrong result |
| 3 | Narrowing does not apply to a property access (`o.port`) | `testdata/diff` expansion | Wrong result |
| 4 | An undeclared name is not reported (TS2304, TS2552) | `testdata/diff` expansion | Wrong result |

`fuzz-aot-wasm.mjs` found no bug in `ts-silk aot`. More than 9,000 generated programs over 18 seeds
compiled, validated, and agreed with the reference evaluator on every call. See
[AOT results](#aot-results).

None of these is fixed here: this lane owns `tests/fuzz/` and `testdata/diff/` only.

## 1. Deep nesting overflows the native stack

`ts-silk check` and `ts-silk emit` die with `fatal trap: stack overflow` and exit status 139
(`SIGSEGV`) on input that tsgo accepts.

```sh
node -e 'process.stdout.write("const v = " + "(".repeat(3000) + "1" + ")".repeat(3000) + ";\n")' > deep.ts
build/aarch64-apple-darwin/release/ts-silk check deep.ts   # fatal trap: stack overflow, exit 139
build/aarch64-apple-darwin/release/ts-silk emit deep.ts    # fatal trap: stack overflow, exit 139
/tmp/tsgo-oracle --noEmit --skipLibCheck deep.ts           # exit 0
```

A long chain crashes `check` only, so the checker recurses too, not just the parser:

```sh
node -e 'process.stdout.write("const a: any = 0;\nconst v = a" + ".b".repeat(5000) + ";\n")' > chain.ts
build/aarch64-apple-darwin/release/ts-silk check chain.ts  # fatal trap: stack overflow, exit 139
build/aarch64-apple-darwin/release/ts-silk emit chain.ts   # exit 0
/tmp/tsgo-oracle --noEmit --skipLibCheck chain.ts          # exit 0
```

Smallest crashing depth per construct, found by bisection with the default 8 MB stack
(`ulimit -s` = 8176):

| Construct | Example at depth 3 | `check` | `emit` |
| --- | --- | --- | --- |
| Type arguments | `type T = Array<Array<Array<number>>>;` | 1516 | 1516 |
| Array literals | `const v = [[[1]]];` | 1927 | 1927 |
| Parenthesized types | `type T = (((number)));` | 2151 | 2151 |
| Nested templates | `` `a${`a${`a${1}b`}b`}b` `` | 2206 | 2206 |
| Parentheses | `const v = (((1)));` | 2658 | 2658 |
| Arrow bodies | `const v = (x) => (x) => (x) => 1;` | 3928 | 5082 |
| Blocks | `function f(x) {{{}}}` | 4085 | 4085 |
| Property chain | `const v = a.b.b.b;` | 4672 | 25939 |
| Call chain | `const v = f()()();` | 4846 | 25939 |
| Prefix operators | `const v = !!!1;` | 5761 | 10365 |
| Binary chain | `const v = 1 + 1 + 1 + 1;` | 6247 | 25939 |
| Conditional | `const v = x ? x ? x ? 1 : 0 : 0 : 0;` | 6480 | 12957 |
| `else if` chain | `if (x) {} else if (x) {} else {}` | 6565 | 13294 |
| Union type | `type T = 1 \| 1 \| 1 \| 1;` | none up to 400000 | none up to 400000 |

tsgo runs on growable goroutine stacks, so the ported recursive descent needs either a depth
counter that reports a diagnostic or a larger stack.

**Effect on the fuzzer.** The default run of `fuzz-parser-scanner.mjs` nests at most 400 levels
and chains at most 3000 links, below every threshold above, so it passes. `--deep` generates 3000
to 20000 levels and fails today:

```sh
bun tests/fuzz/fuzz-parser-scanner.mjs --deep --cases=60   # 49 crashes, FAIL
```

After the fix, `--deep` must pass and the default limits in `depth()` can be removed.

## 2. `check` exits 0 on scanner errors

The scanner's diagnostics do not reach `ts-silk check`. A file with an unterminated literal or an
invalid numeric literal reports `0 errors`. Parser errors (`const = ;`, `let x = (1;`) are reported
correctly.

```sh
printf 'const s = "abc\n' > unterminated.ts
build/aarch64-apple-darwin/release/ts-silk check unterminated.ts   # ts-silk check: 0 errors, exit 0
build/aarch64-apple-darwin/release/ts-silk emit unterminated.ts    # prints: const s = "abc;   exit 0
/tmp/tsgo-oracle --noEmit --skipLibCheck unterminated.ts           # error TS1002: Unterminated string literal.
```

| Input | `ts-silk check` | tsgo |
| --- | --- | --- |
| `const s = "abc` | exit 0 | TS1002: Unterminated string literal. |
| ``const s = `abc`` | exit 0 | TS1160: Unterminated template literal. |
| `/* open` | exit 0 | TS1010: '*/' expected. |
| `const a = 08;` | exit 0 | TS1489: Decimals with leading zeros are not allowed. |
| `const a = 1__0;` | exit 0 | TS6189: Multiple consecutive numeric separators are not permitted. |

This is why 64% of the adversarial inputs in a default parser-fuzz run exit 0. The parser fuzzer
asserts crashes and hangs only, so it cannot fail on this bug. No `testdata/diff` fixture covers it,
because the oracle run must agree 100%; add the five inputs above as fixtures with the fix.

## 3. Narrowing does not apply to a property access

A `=== undefined` or `typeof` guard narrows an identifier but not a property access, so valid code
is rejected.

```ts
// narrow.ts
interface O { port?: number; }
function f(o: O): number {
  if (o.port === undefined) { return 80; }
  return o.port;
}
```

```sh
build/aarch64-apple-darwin/release/ts-silk check narrow.ts   # error: Type 'number | undefined' is not assignable to type 'number'.  exit 1
/tmp/tsgo-oracle --noEmit --skipLibCheck narrow.ts           # exit 0
```

The same guard on a parameter passes in both (`function f(p: number | undefined): number
{ if (p === undefined) { return 80; } return p; }`). `typeof o.port === "string"` on a
`number | string` property fails the same way.

`testdata/diff/07-optional-properties.ts` and `12-union-narrowing.ts` narrow identifiers only. Add
`narrow.ts` as a fixture with the fix.

## 4. An undeclared name is not reported

```sh
printf 'x = 1;\nconst y: number = undefinedName;\n' > names.ts
build/aarch64-apple-darwin/release/ts-silk check names.ts   # ts-silk check: 0 errors, exit 0
/tmp/tsgo-oracle --noEmit --skipLibCheck names.ts
# names.ts(1,1): error TS2304: Cannot find name 'x'.
# names.ts(2,19): error TS2552: Cannot find name 'undefinedName'. Did you mean 'undefined'?
```

No `testdata/diff` fixture reads an undeclared name, for the same reason as bug 2.

## Not bugs

Two fuzzer reports were traced to the fuzzer and fixed there. They are listed so nobody chases them
again.

- **`a < (b > (c))` fails to parse.** TypeScript reads `<(b>` as the start of a type-argument list
  followed by a call. tsgo reports TS1005 on `const a = 1 < (2 > (3));` and ts-silk reports a parse
  failure on the same input, so ts-silk matches upstream. The generator now prints `a < 0 + (...)`.
- **`c0 += f()` where `f` assigns `c0`.** The first reference evaluator read `c0` after calling
  `f`. JavaScript reads the target first, and ts-silk does the same. The reference was wrong; it now
  reads the target before it evaluates the right-hand side.

## AOT results

`bun tests/fuzz/fuzz-aot-wasm.mjs` with the default seed 20261205 and 150 cases, plus soak runs of
400 to 1500 cases on seeds 1 to 7, 11 to 14, and 21 to 26: 0 divergences. The comparison is not
vacuous. Each `--sabotage` mode breaks one rule of the reference and the default run then reports:

| Mode | Rule broken in the reference | Diverging cases of 150 |
| --- | --- | --- |
| `--sabotage=fifo` | Finalizers run oldest first | 26 |
| `--sabotage=no-restore` | `provideService` keeps the override | 89 |
| `--sabotage=catch-any` | `catchTag` ignores the tag | 64 |
| `--sabotage=keep-finalizer-failure` | A failing finalizer replaces the result | 66 |
