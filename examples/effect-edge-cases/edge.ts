// Edge cases for the ts-silk Effect.ts AOT compiler. Each export is checked by run-examples.mjs
// for its result, the pending error tag, the finalizer-stack depth, and the cleanup log.

type f64 = number;
interface Vec { x: f64; y: f64; n: number }
let log = 0;
let counter = 0;
const BASE = 100;
export function getLog(): number { return log; }
export function reset(): number { log = 0; counter = 0; return 0; }

function mayFail(x: number): number {
  if (x < 0) { return Effect.fail(new Neg(x)); }
  if (x === 13) { return Effect.fail(new Unlucky(x)); }
  return x * 2;
}

// gen operand inside catchAll: return in the middle, failure after partial work
export function genInCatch(x: number): number {
  return Effect.catchAll(Effect.gen(function* () {
    log = log + 1;
    if (x === 0) { return 7; }
    const a = yield* mayFail(x);
    log = log + 10;
    return a + 1;
  }), (e) => 0 - 1000 + e);
}

// handler that itself fails: the new failure propagates
export function handlerFails(x: number): number {
  return Effect.catchTag(mayFail(x), "Neg", (e) => Effect.fail(new Unlucky(e * 2)));
}

// finalizer that fails: swallowed; the pending failure is preserved
export function finalizerFails(x: number): number {
  return Effect.scoped(Effect.gen(function* () {
    const r = yield* Effect.acquireRelease(Effect.succeed(x), (res) => { log = log + 1; return mayFail(0 - 5); });
    return yield* mayFail(r);
  }));
}

// scoped inside a loop, with break and return inside loops in an inlined gen inside catchAll
export function loopScoped(n: number): number {
  let i = 0;
  let acc = 0;
  while (i < n) {
    acc = acc + Effect.scoped(Effect.gen(function* () {
      const r = yield* Effect.acquireRelease(Effect.succeed(i), (res) => { log = log + res; });
      return r * 2;
    }));
    i = i + 1;
  }
  return acc;
}

export function returnInLoop(n: number): number {
  return Effect.catchAll(Effect.gen(function* () {
    let i = 0;
    while (true) {
      if (i === n) { return i * 3; }
      if (i === 50) { return yield* Effect.fail(99); }
      i = i + 1;
    }
  }), (e) => 0 - e);
}

// recursion with one open resource per level: finalizer stack depth > 1 across calls
function nest(d: number): number {
  if (d === 0) { return mayFail(0 - 1); }
  const r = Effect.acquireRelease(Effect.succeed(d), (res) => { log = log * 10 + res; });
  return nest(d - 1) + r;
}
export function nestAll(d: number): number {
  return Effect.catchAll(Effect.scoped(nest(d)), (e) => e);
}

// conditional with a failing arm, compound assignment on global, ++
export function condFail(x: number): number {
  const v = x > 5 ? Effect.fail(new Neg(x)) : x + 1;
  counter += v;
  ++counter;
  return counter;
}

// f64 fields in an interface
function norm2(v: Vec): f64 { return v.x * v.x + v.y * v.y; }
export function vecTest(a: f64, b: f64): f64 {
  const v: Vec = { x: a, y: b, n: 3 };
  return norm2(v) + v.n;
}
export function floatLocal(a: number): f64 {
  let t = 0.5;
  t = t + a;
  t *= 2.0;
  return -t;
}
export function intDiv(a: number, b: number): number { return a / b + a % b; }
export function bits(a: number): number { return ((a << 3) | 1) ^ (a >> 1) & ~0 >>> 60; }
export function minmax(a: number, b: number): number { return Math.max(a, b) * 10 + Math.min(a, b) + Math.abs(a - b - 100); }

// try/catch nested in loop with continue; catch binding shadowing
export function tryLoop(n: number): number {
  let i = 0;
  let acc = 0;
  while (i < n) {
    i = i + 1;
    try {
      acc = acc + mayFail(i === 3 ? 0 - 1 : i);
    } catch (e) {
      acc = acc + 1000;
      continue;
    }
    acc = acc + 1;
  }
  return acc;
}

// closures: capture, pass as argument, call through a parameter
function apply(f: number, x: number): number { return f(x) + f(x + 1); }
export function closures(k: number): number {
  const scale = k * 2;
  return apply((v) => v * scale, 3) + apply(mayFail, 4);
}
export function closureFails(k: number): number {
  return Effect.catchAll(apply(mayFail, k), (e) => e);
}
export function tagOfCaught(x: number): number {
  return Effect.catchAll(mayFail(x), (e) => e._tag === "Unlucky" ? 13000 + e : (e._tag === "Neg" ? 1 : 2));
}
export function constFold(x: number): number {
  const a = BASE * 2 + 1;
  const b = a > 200 ? 5 : missing(x);
  if (false) { return missing2(x); }
  while (0) { missing3(); }
  return x + a + b + (true && 3) + (0 || 4);
}

// ---- Link soundness regressions ------------------------------------------------------------------

// A function passed as a value is a call-graph edge: `viaMap` can fail with mayFail's tags, so the
// catchTag below must stay and the call in `viaMapCaller` must test $err_tag.
function viaMap(x: number): number {
  return Effect.map(Effect.succeed(x), mayFail);
}
export function viaMapCaught(x: number): number {
  return Effect.catchTag(viaMap(x), "Neg", (e) => 0 - 7);
}
export function viaMapCaller(x: number): number {
  const v = viaMap(x);
  log = log + 1;
  return v;
}

// Re-throwing a caught binding keeps an unknown tag: the outer catchTag must stay.
function rethrows(x: number): number {
  try {
    return mayFail(x);
  } catch (e) {
    throw e;
  }
}
export function rethrowCaught(x: number): number {
  return Effect.catchTag(rethrows(x), "Unlucky", (e) => 0 - e);
}

// A scope-using function passed as a value keeps the enclosing Effect.scoped alive.
function opener(x: number): number {
  return Effect.acquireRelease(Effect.succeed(x), (res) => { log = log + res; });
}
export function scopedViaMap(x: number): number {
  const r = Effect.scoped(Effect.map(Effect.succeed(x), opener));
  return r * 1000 + log;
}

// Float constants widen an anonymous struct field to f64 in every literal of that layout.
function ratio(r: number): f64 {
  return r.rate * 2.0;
}
export function floatField(n: number): f64 {
  const a = { rate: n };
  const b = { rate: 0.25 };
  return ratio(a) + ratio(b);
}

// Module-level closures: a static closure record, called with call_indirect.
const triple = (v) => v * 3;
const addBase = function (a: number, b: number): number {
  return a + b + BASE;
};
export function moduleClosures(x: number): number {
  return addBase(triple(x), 1);
}
