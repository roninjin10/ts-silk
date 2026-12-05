// Regression cases from an independent review of the Link facts and the walker. Each export must
// return the value noted in run-examples.mjs with no pending error. Most of these returned a wrong
// value before the fix because a Link fact under-approximated what the generated code does.

type f64 = number;
interface A { x: number; y: number; }
interface B { y: number; x: number; }
const Live = Layer.succeed(S, 1);
let cleaned = 0;
function identity(x: number): number { return x; }
export function failingArgumentUnderCatch(): number { return Effect.catchTag(identity(Effect.fail("E")), "E", () => 42); }
export function serviceArgumentUnderProvide(): number { return Effect.provideService(identity(S), S, 9); }
function makeRelease(): number { return Effect.fail("E"); }
function open3(): number { return Effect.acquireRelease(1, makeRelease()); }
export function failingFinalizerExpression(): number { return Effect.catchTag(open3(), "E", () => 42); }
function read4(): number { { const S = 2; } return S; }
export function blockShadowedService(): number { return Effect.provideService(read4(), S, 9); }
function invoke5(Math: number): number { return Math.go(); }
export function shadowedMath(): number { const obj = { go: () => Effect.fail("E") }; return Effect.catchTag(invoke5(obj), "E", () => 42); }
function work(): number { return 0; }
export function shadowedFunctionUnderScoped(): number {
  cleaned = 0;
  const work = () => Effect.addFinalizer((x) => { cleaned = 1; });
  Effect.scoped(work());
  return cleaned;
}
export function capturedErrorRethrow(): number {
  return Effect.catchTag(Effect.catchAll(Effect.fail("E"), (e) => { const again = () => Effect.fail(e); return again(); }), "E", () => 42);
}
export function storedZeroArgFinalizer(): number { const release = () => 0; return Effect.scoped(Effect.acquireRelease(7, release)); }
export function localCallbackInMap(): number { const inc = (x) => x + 1; return Effect.map(4, inc); }
function read11(b: B): number { return b.x; }
export function annotatedLayoutWins(): number { const b: B = { y: 2, x: 1 }; return read11(b); }
export function nestedLayouts(): number { const a = { p: { x: 1 } }; const b = { p: { pad: 9, x: 2 } }; return b.p.x + a.p.x * 0; }
export function joinedReturnTypes(flag: number): f64 { const value = Effect.gen(function* () { if (flag) return 1; return 1.5; }); return value; }
export function floatHandlerResult(): f64 { return Effect.catchAll(Effect.fail("E"), () => 1.5); }
export function floatThroughMap(): f64 { return Effect.map(Effect.succeed(1.5), (x) => x + 1.0); }
export function nanIsFalsy(z: f64): number { return (z / z) ? 1 : 2; }
export function negativeZero(): f64 { return 1.0 / -0.0; }
