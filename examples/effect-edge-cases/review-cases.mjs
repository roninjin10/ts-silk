// Regression cases from the second review. Each case is a small program compiled on its own.
// A case with `checks` must compile with no diagnostics and return the listed values; a check is
// [call, expected result, expected error tag (default 0)]. A case with `diagnostic` must be refused
// with that message: the compiler reports the construct instead of miscompiling it.

const F = "type f64 = number;\n";

export const cases = [
  {
    name: "f01",
    about: "a module closure named like an error tag is still a closure call",
    source: `const Boom = (x) => Effect.fail("Other");
function callsBoom(): number { return Boom(1); }
function mk(): number { return Effect.fail("Boom"); }
export function unchecked(): number { const v = callsBoom(); return v + 100; }
export function handlerRemoved(): number { return Effect.catchAll(callsBoom(), () => 42); }
let log = 0;
const Reg = () => Effect.addFinalizer(() => { log = log + 1; });
function mk2(): number { return Effect.fail("Reg"); }
export function scopeVariant(): number { Effect.scoped(Reg()); return log; }`,
    checks: [[e => e.unchecked(), 0n, 1], [e => e.handlerRemoved(), 42n], [e => e.scopeVariant(), 1n]],
  },
  {
    name: "f02",
    about: "a helper closure returning { _tag } raises that tag, read from the payload",
    source: `const NotFound = (id) => ({ _tag: "NotFound", id: id });
function find(id: number): number { return Effect.fail(NotFound(id)); }
export function ctorPattern(): number { return Effect.catchTag(find(7), "NotFound", (e) => e.id); }`,
    checks: [[e => e.ctorPattern(), 7n]],
  },
  {
    name: "f03",
    about: "a service read by a finalizer keeps provideService",
    source: `const Live = Layer.succeed(S, 1);
let seen = 0;
function inner(): number { return Effect.scoped(Effect.addFinalizer(() => { seen = S; })); }
export function a(): number { Effect.provideService(inner(), S, 9); return seen; }
export function b(): number { Effect.provideService(Effect.succeed(inner()), S, 9); return seen; }`,
    checks: [[e => e.a(), 9n], [e => e.b(), 9n]],
  },
  {
    name: "f04a",
    about: "passing a wider interface where a narrower one is declared",
    source: `interface Named { name: number; }
interface User { id: number; name: number; }
function getName(n: Named): number { return n.name; }
export function widthSubtype(): number { const u: User = { id: 7, name: 42 }; return getName(u); }`,
    diagnostic: "different struct layout",
  },
  {
    name: "f04b",
    about: "passing a literal laid out as one interface to a parameter of another",
    source: `interface P { x: number; y: number; }
interface Q { y: number; x: number; }
function takesQ(q: Q): number { return q.x * 10 + q.y; }
export function order(): number { const o = { y: 1, x: 2 }; return takesQ(o); }`,
    diagnostic: "different struct layout",
  },
  {
    name: "f04c",
    about: "a conditional over two layouts has no single field offset",
    source: `interface Named { name: number; }
interface User { id: number; name: number; }
export function cond(c: number): number { const a: Named = { name: 1 }; const u: User = { id: 7, name: 42 }; return (c ? a : u).name; }`,
    diagnostic: "field offset is ambiguous",
  },
  {
    name: "f05",
    about: "f64 fields through conditionals, Effect.map, and catchTag handlers",
    source: F + `interface PF { x: f64; }
interface QI { pad: number; x: number; }
function pay(v: f64): number { return Effect.fail({ _tag: "Bad", amount: 1.5 }); }
function other(): number { const s = { id: 1, amount: 5 }; return s.amount; }
export function condBase(c: number): f64 { const a: PF = { x: 1.5 }; const b: PF = { x: 2.5 }; return (c ? a : b).x + 1; }
export function condBaseCmp(c: number): number { const a: PF = { x: 1.5 }; const b: PF = { x: 2.5 }; return (c ? a : b).x > 1 ? 1 : 0; }
export function mapObj(): f64 { return Effect.catchAll(Effect.map(Effect.succeed({ x: 1.5 }), (o) => o.x), () => 0); }
export function handlerF64(): f64 { return Effect.catchTag(pay(1.0), "Bad", (e) => e.amount); }`,
    checks: [[e => e.condBase(1n), 2.5], [e => e.condBaseCmp(1n), 1n], [e => e.mapObj(), 1.5], [e => e.handlerF64(), 1.5]],
  },
  {
    name: "f06",
    about: "a float Layer.succeed value makes an f64 service slot",
    source: F + `const TaxLive = Layer.succeed(TaxRate, 0.15);
export function svcFloat(price: f64): f64 { return Effect.gen(function* () { const r = yield* TaxRate; return price * r; }); }
export function provFloat(): f64 { return Effect.provideService(svcFloat(100.0), TaxRate, 0.5); }`,
    checks: [[e => e.svcFloat(100), 15], [e => e.provFloat(), 50], [e => e.svcFloat(100), 15]],
  },
  {
    name: "f07",
    about: "a local named like a bare intrinsic is the local",
    source: `export function localSync(): number { const sync = (x) => x + 1; return sync(1); }
export function paramSucceed(n: number): number { const succeed = (x) => x * 2; return succeed(n); }`,
    checks: [[e => e.localSync(), 2n], [e => e.paramSucceed(5n), 10n]],
  },
  {
    name: "f08",
    about: "a float literal field does not select an integer interface",
    source: F + `interface Pt { x: number; y: number; }
export function ifaceCollision(): f64 { const o = { x: 1.5, y: 2 }; return o.x; }`,
    checks: [[e => e.ifaceCollision(), 1.5]],
  },
  {
    name: "f09",
    about: "a module const annotated number keeps its float initializer",
    source: F + `const RATE: number = 0.15;
export function rate(): f64 { return RATE * 100.0; }`,
    checks: [[e => e.rate(), 15]],
  },
  {
    name: "f10a",
    about: "assigning f64 to an integer binding",
    source: F + `export function f(): f64 { let x = 0; x = x + 0.5; x = x + 0.5; return x; }`,
    diagnostic: "f64 value where an integer is expected",
  },
  {
    name: "f10b",
    about: "returning f64 from a function declared number",
    source: `function half(x: number): number { return x / 2.0; }
export function f(): number { return half(3); }`,
    diagnostic: "f64 value where an integer is expected",
  },
  {
    name: "f10c",
    about: "an f64 function used as a closure",
    source: F + `function half(x: f64): f64 { return x / 2.0; }
export function f(): number { const h = half; return h(3) * 10; }`,
    diagnostic: "used as a closure",
  },
  {
    name: "f10d",
    about: "an f64 error payload",
    source: F + `export function f(): f64 { return Effect.catchAll(Effect.fail(2.5), (e) => e); }`,
    diagnostic: "f64 value where an integer is expected",
  },
  {
    name: "f10e",
    about: "an f64 resource",
    source: F + `export function f(): f64 { return Effect.scoped(Effect.acquireRelease(1.5, (r) => 0)); }`,
    diagnostic: "f64 value where an integer is expected",
  },
  {
    name: "f11",
    about: "% on f64",
    source: F + `export function fmod(a: f64): f64 { return a % 2.0; }`,
    diagnostic: "f64 value where an integer is expected",
  },
  {
    name: "f12",
    about: "Math.max / Math.min with more than two arguments",
    source: `export function m(): number { return Math.max(1, 2, 3) * 10 + Math.min(4, 2, 3); }`,
    checks: [[e => e.m(), 32n]],
  },
  {
    name: "f13",
    about: "constant default parameter values",
    source: `function dflt(x: number = 5): number { return x; }
export function d(): number { return dflt() * 10 + dflt(2); }`,
    checks: [[e => e.d(), 52n]],
  },
  {
    name: "f14a",
    about: "_tag of plain objects registers its tags",
    source: `function tagOf(o: number): number { return o._tag; }
export function unregTags(): number { const a = { _tag: "A", v: 1 }; const b = { _tag: "B", v: 2 }; return tagOf(a) === tagOf(b) ? 1 : 0; }`,
    checks: [[e => e.unregTags(), 0n]],
  },
  {
    name: "f14b",
    about: "_tag from a variable",
    source: `export function f(): number { const t = "A"; const o = { _tag: t, v: 1 }; return o.v; }`,
    diagnostic: "_tag must be a string literal",
  },
  {
    name: "f15",
    about: "a top-level statement",
    source: `let x = 0;
x = 5;
export function topLevel(): number { return x; }`,
    diagnostic: "top-level statement is not executed",
  },
  {
    name: "f16a",
    about: "an export named memory",
    source: `export function memory(): number { return 1; }`,
    diagnostic: "export name is reserved",
  },
  {
    name: "f16b",
    about: "two exports with one name",
    source: `export function dup(): number { return 1; }
export function dup(): number { return 2; }`,
    diagnostic: "export name is reserved or already exported",
  },
  {
    name: "f16c",
    about: "an export in the reserved ABI namespace",
    source: `export function __ts_silk_alloc(n: number): number { return n; }`,
    diagnostic: "export name is reserved",
  },
  {
    name: "f17",
    about: "??",
    source: `export function f(c: number): number { const v = c ? null : 3; return v ?? 7; }`,
    diagnostic: "?? is not supported",
  },
  {
    name: "f18",
    about: "string concatenation",
    source: `export function f(): number { const s = "a" + "b"; return s === "ab" ? 1 : 0; }`,
    diagnostic: "string operands are not supported",
  },
  {
    name: "f19",
    about: "Math.round rounds half up exactly and returns an integer",
    source: F + `export function round1(x: f64): number { return Math.round(x); }`,
    checks: [[e => e.round1(0.49999999999999994), 0n], [e => e.round1(4503599627370497), 4503599627370497n], [e => e.round1(2.5), 3n], [e => e.round1(-2.5), -2n], [e => e.round1(-0.2), 0n]],
  },
  {
    name: "fu1",
    about: "Effect.fail(Number(x)) is an untagged Error",
    source: `function f(x: number): number { return Effect.fail(Number(x)); }
export function g(): number { return Effect.catchTag(f(3), "Error", (e) => e + 1); }`,
    checks: [[e => e.g(), 4n]],
  },
  {
    name: "fu2",
    about: "fail sites with different payload layouts for one tag",
    source: `function a(): number { return Effect.fail(new T({ x: 1, y: 2 })); }
function b(): number { return Effect.fail(new T({ y: 5, x: 6 })); }
function c(): number { return Effect.fail(new T(9)); }
export function g(k: number): number { return Effect.catchTag(k === 0 ? a() : (k === 1 ? b() : c()), "T", (e) => 77); }`,
    checks: [[e => e.g(0n), 77n], [e => e.g(2n), 77n]],
  },
];
