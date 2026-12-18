#!/usr/bin/env bun
// Differential fuzzer for `ts-silk aot`.
//
// Each case builds one random program AST, prints it as Effect.ts (even cases) or VibeLang (odd
// cases), compiles it to WebAssembly, validates the binary, and runs every export on several
// inputs. An independent reference evaluator interprets the same AST with BigInt i64 arithmetic.
// The fuzzer compares the result, the pending error tag and payload, the finalizer-stack depth,
// and every cleanup counter after every call.
//
//   bun tests/fuzz/fuzz-aot-wasm.mjs [--cases=150] [--seed=20261205] [--case=N] [--lang=ts|vibe]
//                                    [--inputs=6] [--print] [--keep] [--minimize]
//
// --case=N reruns one case of a seed. --print writes each program to stdout. --keep keeps the work
// directory. --case=N --minimize shrinks a diverging case to a small standalone repro. Exit status is 1 on any divergence, compile diagnostic, invalid binary, or crash.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { releaseBinary } from "../../scripts/native-targets.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const tsSilkBin = process.env.TS_SILK_BIN ?? releaseBinary(root);
const wasmValidate = process.env.WASM_VALIDATE ?? "/opt/homebrew/bin/wasm-validate";

const argv = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
  if (!m) {
    console.error(`unknown argument: ${a}`);
    process.exit(2);
  }
  argv[m[1]] = m[2] ?? "1";
}
const CASES = Number(argv.cases ?? 150);
const SEED = Number(argv.seed ?? 20261205) >>> 0;
const ONLY = argv.case === undefined ? -1 : Number(argv.case);
const LANG = argv.lang ?? "both";
const INPUTS = Number(argv.inputs ?? 6);
// --sabotage=<mode> breaks one rule of the reference on purpose. A run must then report
// divergences, which shows that the comparison can see that rule. Modes: fifo (finalizers run
// oldest first), no-restore (provideService keeps the override), catch-any (catchTag ignores the
// tag), keep-finalizer-failure (a failing finalizer replaces the result).
const SABOTAGE = argv.sabotage ?? "";

// ---- PRNG ----------------------------------------------------------------------------------------

function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mix32(h) {
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

// Two full avalanche rounds, so neighbouring seeds share no cases.
function caseSeed(seed, index) {
  return mix32(mix32(seed + 0x9e3779b9) ^ Math.imul(index + 1, 0x27d4eb2f));
}

class Rand {
  constructor(seed) {
    this.next = mulberry32(seed);
  }
  int(n) {
    return Math.floor(this.next() * n);
  }
  range(lo, hi) {
    return lo + this.int(hi - lo + 1);
  }
  chance(p) {
    return this.next() < p;
  }
  pick(list) {
    return list[this.int(list.length)];
  }
  // options: [[weight, value], ...]; entries with weight 0 are never chosen.
  weighted(options) {
    let total = 0;
    for (const [w] of options) total += w;
    let x = this.next() * total;
    for (const [w, v] of options) {
      x -= w;
      if (x < 0) return v;
    }
    return options[options.length - 1][1];
  }
}

// ---- Generator -----------------------------------------------------------------------------------
//
// Expression nodes (all i64-valued):
//   lit var glob field svc bin neg tern land lor math call callc
//   succeed sync fail rethrow gen catchTag catchAll catchAllVal provide scoped acquire map
// Condition nodes: cmp and or not truthy tagis
// Statement nodes:
//   const let struct closure assign gassign fassign if while break continue return expr throw
//   rethrow try
//
// Variable kinds: param, const, let, loop, err (catch binding; `all` when the tag is unknown),
// struct. A release closure is lifted, so it sees only bindings that are never reassigned.

const TAGS = ["NotFound", "Unauthorized", "BadInput"];
const BIN_OPS = ["+", "-", "*", "+", "-", "*", "&", "|", "^"];
const CMP_OPS = ["<", "<=", ">", ">=", "===", "!=="];
const BIG_LITS = [100n, 255n, 1000n, 65536n, 2147483647n, 4294967296n, 1099511627776n, -2147483648n];

class Generator {
  constructor(rand, lang) {
    this.r = rand;
    this.lang = lang;
    this.uid = 0;
  }

  fresh(prefix) {
    return `${prefix}${this.uid++}`;
  }

  program() {
    const r = this.r;
    this.ifaces = [
      { name: "P0", fields: ["a0", "b0"] },
      { name: "P1", fields: ["a1", "b1", "c1"] },
    ];
    this.services = [{ name: "SvcA", init: BigInt(r.range(1, 9)) }];
    if (r.chance(0.7)) this.services.push({ name: "SvcB", init: BigInt(r.range(10, 40)) });
    this.counters = ["c0", "c1", "c2"];
    this.fns = [];
    const count = r.range(3, 6);
    for (let i = 0; i < count; i++) this.fns.push(this.fn(i, count));
    return {
      lang: this.lang,
      ifaces: this.ifaces,
      services: this.services,
      counters: this.counters,
      tags: TAGS,
      fns: this.fns,
    };
  }

  fn(index, count) {
    const r = this.r;
    const params = [];
    const names = ["x", "y", "z"];
    const arity = r.range(1, 3);
    for (let i = 0; i < arity; i++) params.push({ name: names[i], type: "num" });
    // The last two functions always take integers only, so every program has exports to call.
    if (index < count - 2 && r.chance(0.3)) {
      params.push({ name: "p", type: r.int(this.ifaces.length) });
    }
    const fn = {
      name: `f${index}`,
      params,
      exported: params.every((p) => p.type === "num"),
      leaky: false,
      effectFn: this.lang === "vibe" && r.chance(0.5),
      effectType: r.chance(0.5),
      body: null,
    };
    const vars = params.map((p) =>
      p.type === "num" ? { name: p.name, kind: "param" } : { name: p.name, kind: "struct", iface: p.type },
    );
    const ctx = { fn, vars, inGen: false, loop: 0, fin: false, scoped: 0, canReturn: true };
    if (r.chance(this.lang === "ts" ? 0.65 : 0.35)) {
      fn.body = [{ k: "return", e: this.genNode(ctx, 3) }];
    } else {
      fn.body = this.block(ctx, 3, true);
    }
    return fn;
  }

  // ---- statements ----

  block(ctx, depth, mustReturn, minStmts = 1) {
    const r = this.r;
    const inner = { ...ctx, vars: ctx.vars.slice() };
    const out = [];
    const n = r.range(minStmts, minStmts + 3);
    for (let i = 0; i < n; i++) {
      const s = this.stmt(inner, depth);
      out.push(s);
      if (terminates(s)) return out;
    }
    if (mustReturn) out.push({ k: "return", e: this.expr(inner, 2) });
    return out;
  }

  stmt(ctx, depth) {
    const r = this.r;
    const lets = ctx.vars.filter((v) => v.kind === "let");
    const structs = ctx.vars.filter((v) => v.kind === "struct");
    const errs = ctx.vars.filter((v) => v.kind === "err");
    const nested = depth > 0;
    const kind = r.weighted([
      [3, "const"],
      [2, "let"],
      [lets.length ? 2.5 : 0, "assign"],
      [2.5, "gassign"],
      [1, "struct"],
      [1, "closure"],
      [structs.length ? 1 : 0, "fassign"],
      [nested ? 2 : 0, "if"],
      [nested ? 1.5 : 0, "failIf"],
      [nested ? 1.5 : 0, "while"],
      [ctx.loop > 0 ? 0.8 : 0, "loopExit"],
      [ctx.canReturn ? 0.7 : 0, "return"],
      [2.5, "expr"],
      [0.2, "throw"],
      [errs.length ? 0.6 : 0, "rethrow"],
      [nested ? 1.5 : 0, "try"],
    ]);
    switch (kind) {
      case "const":
      case "let": {
        const e = this.expr(ctx, 2);
        const name = this.fresh("v");
        ctx.vars.push({ name, kind });
        return { k: kind, name, e };
      }
      case "assign":
        return { k: "assign", name: r.pick(lets).name, op: r.pick(["=", "=", "+=", "-=", "*="]), e: this.expr(ctx, 2) };
      case "gassign": {
        const c = r.pick(this.counters);
        const e = this.expr(ctx, 1);
        const form = r.int(4);
        if (form === 0) return { k: "gassign", name: c, op: "=", e: bin("+", bin("*", { k: "glob", name: c }, lit(10n)), e) };
        if (form === 1) return { k: "gassign", name: c, op: "+=", e };
        if (form === 2) return { k: "gassign", name: c, op: "=", e: bin("+", { k: "glob", name: c }, lit(1n)) };
        return { k: "gassign", name: c, op: r.pick(["=", "-=", "*="]), e };
      }
      case "struct": {
        const iface = r.int(this.ifaces.length);
        const fields = this.ifaces[iface].fields.map(() => this.expr(ctx, 1));
        const name = this.fresh("s");
        ctx.vars.push({ name, kind: "struct", iface });
        return { k: "struct", name, iface, fields, annotated: r.chance(0.8) };
      }
      case "closure": {
        // A local lambda is lifted to a closure record and called with call_indirect. It captures
        // by value, so it sees only bindings that are never reassigned.
        const name = this.fresh("g");
        const param = this.fresh("a");
        const captured = ctx.vars.filter((v) => v.kind !== "let" && v.kind !== "loop");
        const inner = { ...ctx, vars: [...captured, { name: param, kind: "const" }], inGen: false, loop: 0, fin: true, scoped: 0, canReturn: false };
        const body = this.expr(inner, 2);
        ctx.vars.push({ name, kind: "closure" });
        return { k: "closure", name, param, body, fnExpr: r.chance(0.3) };
      }
      case "fassign": {
        const s = r.pick(structs);
        return { k: "fassign", name: s.name, field: r.pick(this.ifaces[s.iface].fields), op: r.pick(["=", "+="]), e: this.expr(ctx, 1) };
      }
      case "if": {
        const c = this.cond(ctx, 1);
        const then = this.block(ctx, depth - 1, false);
        const otherwise = r.chance(0.4) ? this.block(ctx, depth - 1, false) : null;
        return { k: "if", c, then, otherwise, braces: true };
      }
      case "failIf": {
        const c = this.cond(ctx, 1);
        const failure = this.failStmt(ctx);
        return { k: "if", c, then: [failure], otherwise: null, braces: r.chance(0.7) };
      }
      case "while": {
        const bound = r.chance(0.6) ? lit(BigInt(r.range(0, 4))) : { k: "math", fn: "min", args: [this.pure(ctx, 1), lit(BigInt(r.range(1, 4)))] };
        const name = this.fresh("i");
        const inner = { ...ctx, vars: [...ctx.vars, { name, kind: "loop" }], loop: ctx.loop + 1 };
        const body = this.block(inner, depth - 1, false);
        return { k: "while", name, bound, body };
      }
      case "loopExit": {
        const exit = { k: r.chance(0.5) ? "break" : "continue" };
        return r.chance(0.8) ? { k: "if", c: this.cond(ctx, 1), then: [exit], otherwise: null, braces: true } : exit;
      }
      case "return":
        return { k: "return", e: this.expr(ctx, 2) };
      case "expr":
        return { k: "expr", e: this.eff(ctx, 2) };
      case "throw":
        return this.failStmt(ctx);
      case "rethrow":
        return { k: "rethrow", name: r.pick(errs).name };
      case "try": {
        const body = this.block(ctx, depth - 1, false, 2);
        const name = this.fresh("e");
        const inner = { ...ctx, vars: [...ctx.vars, { name, kind: "err", all: true }] };
        const handler = this.block(inner, depth - 1, false);
        return { k: "try", body, name, handler };
      }
    }
    throw new Error(`unhandled statement kind ${kind}`);
  }

  failStmt(ctx) {
    const r = this.r;
    const failure = this.failNode(ctx);
    if (failure.k === "rethrow") return { k: "rethrow", name: failure.name };
    // `return yield* Effect.fail(...)` and `return Effect.fail(...)` are the Effect.ts spellings.
    if (ctx.canReturn && r.chance(this.lang === "ts" ? 0.6 : 0.2)) return { k: "return", e: failure };
    return { k: "throw", tag: failure.tag, e: failure.e };
  }

  // ---- conditions ----

  cond(ctx, depth) {
    const r = this.r;
    const errAll = ctx.vars.filter((v) => v.kind === "err" && v.all);
    const kind = r.weighted([
      [6, "cmp"],
      [depth > 0 ? 1.2 : 0, "and"],
      [depth > 0 ? 1.2 : 0, "or"],
      [depth > 0 ? 0.6 : 0, "not"],
      [0.8, "truthy"],
      [errAll.length ? 2.5 : 0, "tagis"],
    ]);
    switch (kind) {
      case "cmp": {
        const l = this.expr(ctx, 1);
        const rhs = r.chance(0.6) ? lit(BigInt(r.range(-1, 7))) : this.expr(ctx, 1);
        return { k: "cmp", op: r.pick(CMP_OPS), l, r: rhs };
      }
      case "and":
      case "or":
        return { k: kind, l: this.cond(ctx, depth - 1), r: this.cond(ctx, depth - 1) };
      case "not":
        return { k: "not", c: this.cond(ctx, depth - 1) };
      case "truthy":
        return { k: "truthy", e: this.expr(ctx, 1) };
      case "tagis":
        return { k: "tagis", name: r.pick(errAll).name, tag: r.pick([...TAGS, "Error"]), negate: r.chance(0.25) };
    }
    throw new Error(`unhandled condition kind ${kind}`);
  }

  // ---- expressions ----

  leaf(ctx) {
    const r = this.r;
    const nums = ctx.vars.filter((v) => v.kind !== "struct" && v.kind !== "closure");
    const structs = ctx.vars.filter((v) => v.kind === "struct");
    const svcOk = ctx.inGen || this.lang === "vibe";
    const kind = r.weighted([
      [2, "lit"],
      [nums.length ? 5 : 0, "var"],
      [structs.length ? 2 : 0, "field"],
      [1, "glob"],
      [svcOk ? 1.5 : 0, "svc"],
    ]);
    switch (kind) {
      case "lit":
        return lit(r.chance(0.12) ? r.pick(BIG_LITS) : BigInt(r.range(-3, 12)));
      case "var":
        return { k: "var", name: r.pick(nums).name };
      case "field": {
        const s = r.pick(structs);
        return { k: "field", name: s.name, field: r.pick(this.ifaces[s.iface].fields) };
      }
      case "glob":
        return { k: "glob", name: r.pick(this.counters) };
      case "svc":
        return { k: "svc", name: r.pick(this.services).name, y: true };
    }
    throw new Error(`unhandled leaf kind ${kind}`);
  }

  // Arithmetic with no failure, no trap, and no side effect.
  pure(ctx, depth) {
    const r = this.r;
    if (depth <= 0 || r.chance(0.3)) return this.leaf(ctx);
    const kind = r.weighted([
      [4, "bin"],
      [1, "math"],
      [1, "tern"],
    ]);
    if (kind === "bin") return bin(r.pick(BIN_OPS), this.pure(ctx, depth - 1), this.pure(ctx, depth - 1));
    if (kind === "math") return this.mathNode(() => this.pure(ctx, depth - 1));
    return { k: "tern", c: { k: "cmp", op: r.pick(CMP_OPS), l: this.pure(ctx, depth - 1), r: this.pure(ctx, 0) }, a: this.pure(ctx, depth - 1), b: this.pure(ctx, depth - 1) };
  }

  mathNode(arg) {
    const fn = this.r.pick(["abs", "min", "max"]);
    return { k: "math", fn, args: fn === "abs" ? [arg()] : [arg(), arg()] };
  }

  expr(ctx, depth) {
    const r = this.r;
    if (depth <= 0 || r.chance(0.22)) return this.leaf(ctx);
    const kind = r.weighted([
      [4, "bin"],
      [1.3, "div"],
      [1.3, "tern"],
      [0.6, "logic"],
      [0.8, "math"],
      [0.5, "shift"],
      [0.3, "neg"],
      [ctx.vars.some((v) => v.kind === "closure") ? 1.5 : 0, "callc"],
      [0.4, "selfCall"],
      [this.callable(ctx) ? 2.2 : 0, "call"],
      [3.2, "eff"],
    ]);
    switch (kind) {
      case "bin":
        return bin(r.pick(BIN_OPS), this.expr(ctx, depth - 1), this.expr(ctx, depth - 1));
      case "div": {
        const l = this.expr(ctx, depth - 1);
        const form = r.int(10);
        let divisor;
        if (form < 6) divisor = lit(BigInt(r.pick([1, 2, 3, 5, 7, 10, -1, -2, -3])));
        else if (form < 9) divisor = bin("+", bin("%", { k: "math", fn: "abs", args: [this.expr(ctx, depth - 1)] }, lit(5n)), lit(1n));
        else divisor = this.expr(ctx, depth - 1); // May be zero: both sides must trap.
        return bin(r.pick(["/", "%"]), l, divisor);
      }
      case "tern":
        return { k: "tern", c: this.cond(ctx, 1), a: this.expr(ctx, depth - 1), b: this.expr(ctx, depth - 1) };
      case "logic":
        return { k: r.chance(0.5) ? "land" : "lor", l: this.expr(ctx, depth - 1), r: this.expr(ctx, depth - 1) };
      case "math":
        return this.mathNode(() => this.expr(ctx, depth - 1));
      case "shift":
        return bin(r.pick(["<<", ">>", ">>>"]), this.expr(ctx, depth - 1), lit(BigInt(r.pick([0, 1, 2, 3, 7, 31, 32, 33, 62, 63]))));
      case "neg":
        return { k: "neg", e: this.expr(ctx, depth - 1) };
      case "callc": {
        const closure = r.pick(ctx.vars.filter((v) => v.kind === "closure"));
        return { k: "callc", name: closure.name, arg: this.expr(ctx, depth - 1), y: r.chance(0.5) };
      }
      case "selfCall": {
        // Bounded recursion: the first parameter shrinks on every level and stops at zero.
        const fn = ctx.fn;
        const first = { k: "var", name: fn.params[0].name };
        const args = fn.params.map((q, i) => {
          if (i === 0) return bin("-", { k: "math", fn: "min", args: [first, lit(BigInt(r.range(1, 5)))] }, lit(1n));
          return q.type === "num" ? this.expr(ctx, 0) : { k: "var", name: q.name };
        });
        let call = { k: "call", fn: fn.name, args, y: r.chance(0.7) };
        if (ctx.fin && ctx.scoped === 0) call = { k: "scoped", e: call, y: false, q: r.chance(0.5) };
        return { k: "tern", c: { k: "cmp", op: ">", l: first, r: lit(0n) }, a: call, b: this.expr(ctx, depth - 1) };
      }
      case "call":
        return this.callNode(ctx, depth);
      case "eff":
        return this.eff(ctx, depth);
    }
    throw new Error(`unhandled expression kind ${kind}`);
  }

  callable(ctx) {
    return this.fns.length > 0;
  }

  callNode(ctx, depth) {
    const r = this.r;
    const callee = r.pick(this.fns);
    const args = callee.params.map((p) => {
      if (p.type === "num") return this.expr(ctx, Math.max(0, depth - 1));
      const have = ctx.vars.filter((v) => v.kind === "struct" && v.iface === p.type);
      if (have.length && r.chance(0.6)) return { k: "var", name: r.pick(have).name };
      return { k: "structLit", iface: p.type, fields: this.ifaces[p.type].fields.map(() => this.expr(ctx, 1)) };
    });
    const node = { k: "call", fn: callee.name, args, y: r.chance(0.7) };
    if (callee.leaky && ctx.scoped === 0) {
      // A finalizer that registered a finalizer while its own scope closes has no documented
      // order, so a release closure opens its own scope around a callee that can leak one.
      if (ctx.fin) return { k: "scoped", e: node, y: r.chance(0.7), q: r.chance(0.5) };
      ctx.fn.leaky = true;
    }
    return node;
  }

  failNode(ctx) {
    const r = this.r;
    const errs = ctx.vars.filter((v) => v.kind === "err");
    if (errs.length && r.chance(0.2)) return { k: "rethrow", name: r.pick(errs).name };
    const style = { y: r.chance(0.8), q: r.chance(0.5), bare: r.chance(0.5) };
    if (r.chance(0.2)) {
      // An untagged failure raises `Error`. A bare catch binding as the payload is a rethrow that
      // keeps the caught tag, so it is generated as an explicit `rethrow` node above instead.
      let e = this.pure(ctx, 1);
      if (e.k === "var" && errs.some((v) => v.name === e.name)) e = bin("+", e, lit(1n));
      return { k: "fail", tag: null, e, ...style };
    }
    return { k: "fail", tag: r.pick(TAGS), e: this.pure(ctx, 1), ...style };
  }

  genNode(ctx, depth) {
    const inner = { ...ctx, inGen: true, loop: 0, canReturn: true };
    return { k: "gen", body: this.block(inner, depth, true), y: this.r.chance(0.8), q: this.r.chance(0.5) };
  }

  // An effect that fails on some inputs, to put under a handler.
  failing(ctx, depth) {
    const r = this.r;
    const kind = r.weighted([
      [this.fns.length ? 4 : 0, "call"],
      [depth > 0 ? 3 : 0, "gen"],
      [3, "failIf"],
      [depth > 0 ? 2 : 0, "eff"],
    ]);
    if (kind === "call") return this.callNode(ctx, depth);
    if (kind === "gen") return this.genNode(ctx, depth - 1);
    if (kind === "eff") return this.eff(ctx, depth - 1);
    return { k: "tern", c: this.cond(ctx, 1), a: this.failNode(ctx), b: this.expr(ctx, 1) };
  }

  eff(ctx, depth) {
    const r = this.r;
    const nested = depth > 0;
    const style = { y: r.chance(0.7), q: r.chance(0.5) };
    const kind = r.weighted([
      [1, "succeed"],
      [0.7, "sync"],
      [1, "failIf"],
      [nested ? 2 : 0, "gen"],
      [2.5, "catchTag"],
      [2, "catchAll"],
      [0.7, "catchAllVal"],
      [2.2, "provide"],
      [2, "scoped"],
      [ctx.fin && ctx.scoped === 0 ? 0 : 2.5, "acquire"],
      [0.8, "map"],
      [this.fns.length ? 2 : 0, "call"],
    ]);
    const d = Math.max(0, depth - 1);
    switch (kind) {
      case "succeed":
        return { k: "succeed", e: this.expr(ctx, d), ...style };
      case "sync":
        return { k: "sync", e: this.expr({ ...ctx, inGen: false }, d), ...style };
      case "failIf":
        return { k: "tern", c: this.cond(ctx, 1), a: this.failNode(ctx), b: this.expr(ctx, d) };
      case "gen":
        return this.genNode(ctx, d);
      case "catchTag": {
        const e = this.failing(ctx, d);
        const name = this.fresh("e");
        const tag = r.pick([...TAGS, ...TAGS, "Error"]);
        const inner = { ...ctx, inGen: false, vars: [...ctx.vars, { name, kind: "err", all: false }] };
        return { k: "catchTag", e, tag, name, h: this.expr(inner, d), ...style };
      }
      case "catchAll": {
        const e = this.failing(ctx, d);
        const name = this.fresh("e");
        const inner = { ...ctx, inGen: false, vars: [...ctx.vars, { name, kind: "err", all: true }] };
        return { k: "catchAll", e, name, h: this.expr(inner, d), ...style };
      }
      case "catchAllVal":
        return { k: "catchAllVal", e: this.failing(ctx, d), v: lit(BigInt(r.range(-9, 99))), ...style };
      case "provide": {
        const svc = r.pick(this.services).name;
        const value = this.pure(ctx, 1);
        return { k: "provide", e: this.expr(ctx, d), svc, v: value, ...style };
      }
      case "scoped":
        return { k: "scoped", e: this.expr({ ...ctx, scoped: ctx.scoped + 1 }, d), ...style };
      case "acquire": {
        if (ctx.scoped === 0) ctx.fn.leaky = true;
        const acquire = r.chance(0.5) ? { k: "succeed", e: this.pure(ctx, 1), y: false, q: r.chance(0.5) } : this.expr(ctx, d);
        const name = this.fresh("r");
        const relStyle = r.pick(["block", "block", "sync", "gen"]);
        const captured = ctx.vars.filter((v) => v.kind !== "let" && v.kind !== "loop");
        const inner = {
          ...ctx,
          vars: [...captured, { name, kind: "const" }],
          inGen: relStyle === "gen",
          loop: 0,
          fin: true,
          scoped: 0,
          canReturn: relStyle === "gen",
        };
        const body = this.block(inner, 1, relStyle === "gen");
        return { k: "acquire", e: acquire, name, relStyle, body, ...style };
      }
      case "map": {
        const e = this.expr(ctx, d);
        const name = this.fresh("m");
        const inner = { ...ctx, inGen: false, vars: [...ctx.vars, { name, kind: "const" }] };
        return { k: "map", e, name, h: this.expr(inner, d), ...style };
      }
      case "call":
        return this.callNode(ctx, depth);
    }
    throw new Error(`unhandled effect kind ${kind}`);
  }
}

function lit(v) {
  return { k: "lit", v };
}
function bin(op, l, r) {
  return { k: "bin", op, l, r };
}
function terminates(s) {
  return s.k === "return" || s.k === "break" || s.k === "continue" || s.k === "throw" || s.k === "rethrow";
}

// ---- Printer -------------------------------------------------------------------------------------

class Printer {
  constructor(program) {
    this.p = program;
    this.vibe = program.lang === "vibe";
    this.semi = this.vibe ? "" : ";";
  }

  print() {
    const { p, semi } = this;
    const out = [];
    out.push(`// Generated by tests/fuzz/fuzz-aot-wasm.mjs (${p.lang}).`);
    if (this.vibe) for (const t of p.tags) out.push(`error ${t}`);
    for (const i of p.ifaces) out.push(`interface ${i.name} { ${i.fields.map((f) => `${f}: number`).join("; ")} }`);
    for (const s of p.services) out.push(`const ${s.name}Live = Layer.succeed(${s.name}, ${s.init})${semi}`);
    for (const c of p.counters) out.push(`let ${c} = 0${semi}`);
    for (const c of p.counters) out.push(`export function get_${c}(): number { return ${c}${semi} }`);
    for (const fn of p.fns) {
      const params = fn.params.map((q) => `${q.name}: ${q.type === "num" ? "number" : p.ifaces[q.type].name}`).join(", ");
      const result = !this.vibe && fn.effectType ? `Effect<number, ${p.tags.join(" | ")}, ${p.services.map((s) => s.name).join(" | ")}>` : "number";
      const head = `${fn.exported ? "export " : ""}${fn.effectFn ? "effect " : ""}function ${fn.name}(${params}): ${result} {`;
      out.push(head, ...this.stmts(fn.body, 1, false), "}");
    }
    return out.join("\n") + "\n";
  }

  // `Effect.` is optional in VibeLang, where the intrinsics are also bare names.
  E(node) {
    return this.vibe && !node.q ? "" : "Effect.";
  }

  Y(text, node, g) {
    return g && node.y ? `(yield* ${text})` : text;
  }

  failArg(node, g) {
    if (node.tag === null) return this.expr(node.e, g);
    return this.vibe && node.bare ? `${node.tag}(${this.expr(node.e, g)})` : `new ${node.tag}(${this.expr(node.e, g)})`;
  }

  stmts(list, ind, g) {
    const out = [];
    for (const s of list) out.push(...this.stmt(s, ind, g));
    return out;
  }

  stmt(s, ind, g) {
    const pad = "  ".repeat(ind);
    const { semi } = this;
    const line = (text) => [`${pad}${text}${semi}`];
    switch (s.k) {
      case "const":
      case "let":
        return line(`${s.k} ${s.name} = ${this.expr(s.e, g)}`);
      case "struct": {
        const iface = this.p.ifaces[s.iface];
        const fields = iface.fields.map((f, i) => `${f}: ${this.expr(s.fields[i], g)}`).join(", ");
        return line(`const ${s.name}${s.annotated ? `: ${iface.name}` : ""} = { ${fields} }`);
      }
      case "assign":
      case "gassign":
        return line(`${s.name} ${s.op} ${this.expr(s.e, g)}`);
      case "fassign":
        return line(`${s.name}.${s.field} ${s.op} ${this.expr(s.e, g)}`);
      case "closure":
        if (s.fnExpr) return line(`const ${s.name} = function (${s.param}: number): number { return ${this.expr(s.body, false)}${semi} }`);
        return line(`const ${s.name} = (${s.param}) => ${this.expr(s.body, false)}`);
      case "if": {
        if (!s.braces && s.then.length === 1 && !s.otherwise) {
          return [`${pad}if (${this.cond(s.c, g)}) ${this.stmt(s.then[0], 0, g)[0]}`];
        }
        const out = [`${pad}if (${this.cond(s.c, g)}) {`, ...this.stmts(s.then, ind + 1, g)];
        if (s.otherwise) out.push(`${pad}} else {`, ...this.stmts(s.otherwise, ind + 1, g));
        out.push(`${pad}}`);
        return out;
      }
      case "while":
        return [
          `${pad}let ${s.name} = 0${semi}`,
          `${pad}while (${s.name} < ${this.expr(s.bound, g)}) {`,
          `${pad}  ${s.name} = ${s.name} + 1${semi}`,
          ...this.stmts(s.body, ind + 1, g),
          `${pad}}`,
        ];
      case "break":
      case "continue":
        return line(s.k);
      case "return":
        return line(`return ${this.top(s.e, g)}`);
      case "expr": {
        // VibeLang has no semicolons, so a statement starting with `(` would continue the previous
        // line as a call. `succeed` is the identity and gives the line an identifier to start on.
        const text = this.top(s.e, g);
        return line(this.vibe && text.startsWith("(") ? `Effect.succeed(${text})` : text);
      }
      case "throw":
        return line(`throw ${this.failArg(s, g)}`);
      case "rethrow":
        return line(`throw ${s.name}`);
      case "try":
        return [`${pad}try {`, ...this.stmts(s.body, ind + 1, g), `${pad}} catch (${s.name}) {`, ...this.stmts(s.handler, ind + 1, g), `${pad}}`];
    }
    throw new Error(`cannot print statement ${s.k}`);
  }

  // A statement-level expression never starts with `(`: VibeLang has no semicolons, and a line
  // starting with `(` would continue the previous one.
  top(e, g) {
    const text = this.expr(e, g);
    if (text.startsWith("(yield* ") && text.endsWith(")") && balanced(text.slice(1, -1))) return text.slice(1, -1);
    return text;
  }

  cond(c, g) {
    switch (c.k) {
      case "cmp": {
        // TypeScript reads `a < (b > (c))` as the call `a<(b>(c)` with type arguments and reports
        // TS1005, in tsgo and in ts-silk alike. `0 +` keeps the right operand from starting a type.
        const right = this.expr(c.r, g);
        return `${this.expr(c.l, g)} ${c.op} ${c.op === "<" && right.startsWith("(") ? `0 + ${right}` : right}`;
      }
      case "and":
        return `(${this.cond(c.l, g)} && ${this.cond(c.r, g)})`;
      case "or":
        return `(${this.cond(c.l, g)} || ${this.cond(c.r, g)})`;
      case "not":
        return `!(${this.cond(c.c, g)})`;
      case "truthy":
        return this.expr(c.e, g);
      case "tagis":
        return `${c.name}._tag ${c.negate ? "!==" : "==="} "${c.tag}"`;
    }
    throw new Error(`cannot print condition ${c.k}`);
  }

  block(body, g, ind = 1) {
    return `{\n${this.stmts(body, ind + 1, g).join("\n")}\n${"  ".repeat(ind)}}`;
  }

  expr(e, g) {
    const E = this.E(e);
    switch (e.k) {
      case "lit":
        return e.v < 0n ? `(-${-e.v})` : `${e.v}`;
      case "var":
      case "glob":
        return e.name;
      case "field":
        return `${e.name}.${e.field}`;
      case "structLit": {
        const iface = this.p.ifaces[e.iface];
        return `{ ${iface.fields.map((f, i) => `${f}: ${this.expr(e.fields[i], g)}`).join(", ")} }`;
      }
      case "svc":
        return g ? `(yield* ${e.name})` : e.name;
      case "bin":
        return `(${this.expr(e.l, g)} ${e.op} ${this.expr(e.r, g)})`;
      case "tern":
        return `(${this.cond(e.c, g)} ? ${this.expr(e.a, g)} : ${this.expr(e.b, g)})`;
      case "land":
        return `(${this.expr(e.l, g)} && ${this.expr(e.r, g)})`;
      case "lor":
        return `(${this.expr(e.l, g)} || ${this.expr(e.r, g)})`;
      case "math":
        return `Math.${e.fn}(${e.args.map((a) => this.expr(a, g)).join(", ")})`;
      case "neg":
        return `(-${this.expr(e.e, g)})`;
      case "callc":
        return this.Y(`${e.name}(${this.expr(e.arg, g)})`, e, g);
      case "call":
        return this.Y(`${e.fn}(${e.args.map((a) => this.expr(a, g)).join(", ")})`, e, g);
      case "succeed":
        return this.Y(`${E}succeed(${this.expr(e.e, g)})`, e, g);
      case "sync":
        return this.Y(`${E}sync(() => ${this.expr(e.e, false)})`, e, g);
      case "fail":
        return this.Y(`${E}fail(${this.failArg(e, g)})`, e, g);
      case "rethrow":
        return this.Y(`Effect.fail(${e.name})`, { y: true }, g);
      case "gen":
        return this.Y(`${E}gen(function* () ${this.block(e.body, true)})`, e, g);
      case "catchTag":
        return this.Y(`${E}catchTag(${this.expr(e.e, g)}, "${e.tag}", (${e.name}) => ${this.expr(e.h, false)})`, e, g);
      case "catchAll":
        return this.Y(`${E}catchAll(${this.expr(e.e, g)}, (${e.name}) => ${this.expr(e.h, false)})`, e, g);
      case "catchAllVal":
        return this.Y(`${E}catchAll(${this.expr(e.e, g)}, ${this.expr(e.v, g)})`, e, g);
      case "provide":
        return this.Y(`${E}provideService(${this.expr(e.e, g)}, ${e.svc}, ${this.expr(e.v, g)})`, e, g);
      case "scoped":
        return this.Y(`${E}scoped(${this.expr(e.e, g)})`, e, g);
      case "acquire": {
        let release;
        if (e.relStyle === "block") release = `(${e.name}) => ${this.block(e.body, false)}`;
        else if (e.relStyle === "sync") release = `(${e.name}) => ${E}sync(() => ${this.block(e.body, false)})`;
        else release = `(${e.name}) => ${E}gen(function* () ${this.block(e.body, true)})`;
        return this.Y(`${E}acquireRelease(${this.expr(e.e, g)}, ${release})`, e, g);
      }
      case "map":
        return this.Y(`Effect.map(${this.expr(e.e, g)}, (${e.name}) => ${this.expr(e.h, false)})`, e, g);
    }
    throw new Error(`cannot print expression ${e.k}`);
  }
}

function balanced(text) {
  let depth = 0;
  for (const ch of text) {
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

// ---- Reference evaluator -------------------------------------------------------------------------
//
// Direct-style semantics of the documented ABI: every value is an i64, an effect runs where it is
// written, a failure unwinds to the nearest handler, `scoped` runs its finalizers newest first on
// success and on failure, a failure inside a finalizer is discarded, `provideService` restores the
// service on both paths, and an exported function owns a root scope.

class FailSignal {
  constructor(tag, val) {
    this.tag = tag;
    this.val = val;
  }
}
class ReturnSignal {
  constructor(val) {
    this.val = val;
  }
}
class BreakSignal {}
class ContinueSignal {}
class TrapSignal {}
class BudgetSignal {}

const I64_MIN = -(1n << 63n);
const wrap = (v) => BigInt.asIntN(64, v);
const MAX_STEPS = 200000;
const MAX_FINALIZERS = 96; // The finalizer stack is documented to hold at least 128 entries.
const MAX_CALL_DEPTH = 200;

class Reference {
  constructor(program) {
    this.p = program;
    this.fns = new Map(program.fns.map((f) => [f.name, f]));
    this.reset();
  }

  reset() {
    this.globals = new Map(this.p.counters.map((c) => [c, 0n]));
    this.services = new Map(this.p.services.map((s) => [s.name, s.init]));
    this.finalizers = [];
    this.steps = 0;
    this.callDepth = 0;
  }

  // Returns { kind: "ok", value } | { kind: "fail", tag, val } | { kind: "trap" } | { kind: "budget" }.
  callExport(name, args) {
    this.steps = 0;
    this.callDepth = 0;
    try {
      let outcome;
      try {
        outcome = { kind: "ok", value: this.call(this.fns.get(name), args) };
      } catch (s) {
        if (!(s instanceof FailSignal)) throw s;
        outcome = { kind: "fail", tag: s.tag, val: s.val };
      }
      this.runFinalizers(0);
      return outcome;
    } catch (s) {
      if (s instanceof TrapSignal) return { kind: "trap" };
      if (s instanceof BudgetSignal) return { kind: "budget" };
      throw s;
    }
  }

  call(fn, args) {
    if (++this.callDepth > MAX_CALL_DEPTH) throw new BudgetSignal();
    const env = new Map();
    fn.params.forEach((p, i) => env.set(p.name, args[i]));
    try {
      this.exec(fn.body, env);
      return 0n;
    } catch (s) {
      if (s instanceof ReturnSignal) return s.val;
      throw s;
    } finally {
      this.callDepth--;
    }
  }

  runFinalizers(mark) {
    while (this.finalizers.length > mark) {
      const f = SABOTAGE === "fifo" ? this.finalizers.splice(mark, 1)[0] : this.finalizers.pop();
      const env = new Map(f.env);
      env.set(f.name, f.val);
      try {
        this.exec(f.body, env);
      } catch (s) {
        if (!(s instanceof FailSignal) && !(s instanceof ReturnSignal)) throw s;
        if (SABOTAGE === "keep-finalizer-failure" && s instanceof FailSignal) throw s;
      }
    }
  }

  tick() {
    if (++this.steps > MAX_STEPS) throw new BudgetSignal();
  }

  exec(list, env) {
    for (const s of list) this.execOne(s, env);
  }

  execOne(s, env) {
    this.tick();
    switch (s.k) {
      case "const":
      case "let":
        env.set(s.name, this.ev(s.e, env));
        return;
      case "struct": {
        const fields = this.p.ifaces[s.iface].fields;
        const obj = {};
        fields.forEach((f, i) => (obj[f] = this.ev(s.fields[i], env)));
        env.set(s.name, obj);
        return;
      }
      // A compound assignment reads its target before it evaluates the right-hand side, as in
      // JavaScript: `c0 += f()` adds to the value `c0` had before `f` ran.
      case "assign": {
        const old = env.get(s.name);
        const v = this.ev(s.e, env);
        env.set(s.name, applyAssign(s.op, old, v));
        return;
      }
      case "gassign": {
        const old = this.globals.get(s.name);
        const v = this.ev(s.e, env);
        this.globals.set(s.name, applyAssign(s.op, old, v));
        return;
      }
      case "fassign": {
        const obj = env.get(s.name);
        const old = obj[s.field];
        const v = this.ev(s.e, env);
        obj[s.field] = applyAssign(s.op, old, v);
        return;
      }
      case "closure":
        env.set(s.name, { param: s.param, body: s.body, env: new Map(env) });
        return;
      case "if":
        if (this.cond(s.c, env)) this.exec(s.then, env);
        else if (s.otherwise) this.exec(s.otherwise, env);
        return;
      case "while": {
        env.set(s.name, 0n);
        while (env.get(s.name) < this.ev(s.bound, env)) {
          this.tick();
          env.set(s.name, env.get(s.name) + 1n);
          try {
            this.exec(s.body, env);
          } catch (sig) {
            if (sig instanceof BreakSignal) break;
            if (sig instanceof ContinueSignal) continue;
            throw sig;
          }
        }
        return;
      }
      case "break":
        throw new BreakSignal();
      case "continue":
        throw new ContinueSignal();
      case "return":
        throw new ReturnSignal(this.ev(s.e, env));
      case "expr":
        this.ev(s.e, env);
        return;
      case "throw":
        throw new FailSignal(s.tag ?? "Error", this.ev(s.e, env));
      case "rethrow":
        throw new FailSignal(env.get(`${s.name}#tag`), env.get(s.name));
      case "try":
        try {
          this.exec(s.body, env);
        } catch (sig) {
          if (!(sig instanceof FailSignal)) throw sig;
          env.set(s.name, sig.val);
          env.set(`${s.name}#tag`, sig.tag);
          this.exec(s.handler, env);
        }
        return;
    }
    throw new Error(`cannot execute statement ${s.k}`);
  }

  cond(c, env) {
    switch (c.k) {
      case "cmp": {
        const l = this.ev(c.l, env);
        const r = this.ev(c.r, env);
        switch (c.op) {
          case "<":
            return l < r;
          case "<=":
            return l <= r;
          case ">":
            return l > r;
          case ">=":
            return l >= r;
          case "===":
            return l === r;
          case "!==":
            return l !== r;
        }
        throw new Error(`unknown comparison ${c.op}`);
      }
      case "and":
        return this.cond(c.l, env) && this.cond(c.r, env);
      case "or":
        return this.cond(c.l, env) || this.cond(c.r, env);
      case "not":
        return !this.cond(c.c, env);
      case "truthy":
        return this.ev(c.e, env) !== 0n;
      case "tagis":
        return (env.get(`${c.name}#tag`) === c.tag) !== c.negate;
    }
    throw new Error(`cannot evaluate condition ${c.k}`);
  }

  ev(e, env) {
    this.tick();
    switch (e.k) {
      case "lit":
        return e.v;
      case "var":
        return env.get(e.name);
      case "glob":
        return this.globals.get(e.name);
      case "field":
        return env.get(e.name)[e.field];
      case "structLit": {
        const obj = {};
        this.p.ifaces[e.iface].fields.forEach((f, i) => (obj[f] = this.ev(e.fields[i], env)));
        return obj;
      }
      case "svc":
        return this.services.get(e.name);
      case "bin": {
        const l = this.ev(e.l, env);
        const r = this.ev(e.r, env);
        switch (e.op) {
          case "+":
            return wrap(l + r);
          case "-":
            return wrap(l - r);
          case "*":
            return wrap(l * r);
          case "&":
            return wrap(l & r);
          case "|":
            return wrap(l | r);
          case "^":
            return wrap(l ^ r);
          // Shifts work on 64 bits. The generator only shifts by a literal in 0..63.
          case "<<":
            return wrap(l << r);
          case ">>":
            return l >> r;
          case ">>>":
            return wrap(BigInt.asUintN(64, l) >> r);
          case "/":
            if (r === 0n || (l === I64_MIN && r === -1n)) throw new TrapSignal();
            return wrap(l / r);
          case "%":
            if (r === 0n) throw new TrapSignal();
            return wrap(l % r);
        }
        throw new Error(`unknown operator ${e.op}`);
      }
      case "tern":
        return this.cond(e.c, env) ? this.ev(e.a, env) : this.ev(e.b, env);
      case "land": {
        const l = this.ev(e.l, env);
        return l === 0n ? l : this.ev(e.r, env);
      }
      case "lor": {
        const l = this.ev(e.l, env);
        return l !== 0n ? l : this.ev(e.r, env);
      }
      case "math": {
        const a = e.args.map((x) => this.ev(x, env));
        if (e.fn === "abs") return wrap(a[0] < 0n ? -a[0] : a[0]);
        if (e.fn === "min") return a[0] < a[1] ? a[0] : a[1];
        return a[0] > a[1] ? a[0] : a[1];
      }
      case "neg":
        return wrap(-this.ev(e.e, env));
      case "callc": {
        const closure = env.get(e.name);
        const arg = this.ev(e.arg, env);
        const inner = new Map(closure.env);
        inner.set(closure.param, arg);
        return this.ev(closure.body, inner);
      }
      case "call": {
        const args = e.args.map((x) => this.ev(x, env));
        return this.call(this.fns.get(e.fn), args);
      }
      case "succeed":
      case "sync":
        return this.ev(e.e, env);
      case "fail":
        throw new FailSignal(e.tag ?? "Error", this.ev(e.e, env));
      case "rethrow":
        throw new FailSignal(env.get(`${e.name}#tag`), env.get(e.name));
      case "gen":
        try {
          this.exec(e.body, env);
          return 0n;
        } catch (s) {
          if (s instanceof ReturnSignal) return s.val;
          throw s;
        }
      case "catchTag":
      case "catchAll":
      case "catchAllVal":
        try {
          return this.ev(e.e, env);
        } catch (s) {
          if (!(s instanceof FailSignal)) throw s;
          if (e.k === "catchTag" && s.tag !== e.tag && SABOTAGE !== "catch-any") throw s;
          if (e.k === "catchAllVal") return e.v.v;
          env.set(e.name, s.val);
          env.set(`${e.name}#tag`, s.tag);
          return this.ev(e.h, env);
        }
      case "provide": {
        const value = this.ev(e.v, env);
        const saved = this.services.get(e.svc);
        this.services.set(e.svc, value);
        try {
          return this.ev(e.e, env);
        } finally {
          if (SABOTAGE !== "no-restore") this.services.set(e.svc, saved);
        }
      }
      case "scoped": {
        const mark = this.finalizers.length;
        let value;
        let failure = null;
        try {
          value = this.ev(e.e, env);
        } catch (s) {
          if (!(s instanceof FailSignal)) throw s;
          failure = s;
        }
        this.runFinalizers(mark);
        if (failure) throw failure;
        return value;
      }
      case "acquire": {
        const val = this.ev(e.e, env);
        if (this.finalizers.length >= MAX_FINALIZERS) throw new BudgetSignal();
        this.finalizers.push({ env: new Map(env), name: e.name, val, body: e.body });
        return val;
      }
      case "map": {
        const v = this.ev(e.e, env);
        env.set(e.name, v);
        return this.ev(e.h, env);
      }
    }
    throw new Error(`cannot evaluate expression ${e.k}`);
  }
}

function applyAssign(op, old, v) {
  switch (op) {
    case "=":
      return v;
    case "+=":
      return wrap(old + v);
    case "-=":
      return wrap(old - v);
    case "*=":
      return wrap(old * v);
  }
  throw new Error(`unknown assignment ${op}`);
}

// ---- Harness -------------------------------------------------------------------------------------

function signalName(result) {
  if (result.signal) return result.signal;
  if (result.status !== null && result.status >= 128) return `status ${result.status}`;
  return null;
}

function inputsFor(rand, fn) {
  const small = () => BigInt(rand.range(-2, 8));
  const wide = () => rand.pick([0n, 1n, -1n, 13n, 100n, -50n, 2147483648n, 1099511627776n, -(1n << 62n), I64_MIN, (1n << 63n) - 1n]);
  const list = [];
  for (let i = 0; i < INPUTS; i++) {
    list.push(fn.params.map(() => (rand.chance(0.85) ? small() : wide())));
  }
  return list;
}

function buildCase(index) {
  const lang = LANG === "both" ? (index % 2 === 0 ? "ts" : "vibe") : LANG;
  const rand = new Rand(caseSeed(SEED, index));
  const program = new Generator(rand, lang).program();
  const calls = [];
  for (const fn of program.fns) {
    if (!fn.exported) continue;
    for (const args of inputsFor(rand, fn)) calls.push({ fn: fn.name, args });
  }
  for (let i = calls.length - 1; i > 0; i--) {
    const j = rand.int(i + 1);
    [calls[i], calls[j]] = [calls[j], calls[i]];
  }
  return { program, calls };
}

function runCase(index, workDir) {
  const { program, calls } = buildCase(index);
  const report = checkProgram(program, calls, path.join(workDir, `case-${index}`));
  report.index = index;
  if (argv.print) console.log(`// ---- case ${index} ----\n${report.source}`);
  return report;
}

// Compiles one program, runs `calls` in order, and compares each against the reference.
function checkProgram(program, calls, stem) {
  const lang = program.lang;
  const source = new Printer(program).print();
  const file = `${stem}.${lang === "ts" ? "ts" : "vibe"}`;
  const wasm = `${file}.wasm`;
  writeFileSync(file, source);

  const report = { lang, file, source, assertions: 0, calls: 0, traps: 0, failures: 0, skipped: 0, problems: [], failedCall: -1 };
  const problem = (text) => report.problems.push(text);
  const check = (ok, text) => {
    report.assertions++;
    if (!ok) problem(text());
    return ok;
  };

  // a) Compile: exit 0, no crash, no diagnostics section.
  const compile = spawnSync(tsSilkBin, ["aot", file, "-o", wasm], { encoding: "utf8", timeout: 60000 });
  const compileOutput = `${compile.stdout ?? ""}${compile.stderr ?? ""}`.trim();
  if (compile.error) {
    problem(`compiler did not finish: ${compile.error.message}`);
    return report;
  }
  if (!check(signalName(compile) === null, () => `compiler crashed (${signalName(compile)}): ${compileOutput}`)) return report;
  if (!check(compile.status === 0, () => `ts-silk aot exited ${compile.status}: ${compileOutput}`)) return report;
  if (!existsSync(wasm)) {
    problem("ts-silk aot wrote no output file");
    return report;
  }
  const bytes = readFileSync(wasm);

  // b) Validate.
  const validate = spawnSync(wasmValidate, [wasm], { encoding: "utf8", timeout: 60000 });
  if (!check(validate.status === 0, () => `wasm-validate rejected the binary: ${`${validate.stdout}${validate.stderr}`.trim()}`)) return report;

  let module;
  try {
    module = new WebAssembly.Module(bytes);
  } catch (err) {
    problem(`WebAssembly.Module rejected the binary: ${err.message}`);
    return report;
  }
  const diagnostics = WebAssembly.Module.customSections(module, "ts-silk.diagnostics")
    .map((buf) => new TextDecoder().decode(buf).trim())
    .filter(Boolean);
  if (!check(diagnostics.length === 0, () => `diagnostics section present: ${diagnostics.join(" | ")}`)) return report;

  // c) + d) Execute and compare.
  let exports;
  let tagNames;
  const instantiate = () => {
    exports = new WebAssembly.Instance(module).exports;
    const view = new DataView(exports.memory.buffer);
    tagNames = [null];
    for (let id = 1; id <= exports.__ts_silk_err_tag_count(); id++) {
      const ptr = Number(exports.__ts_silk_err_tag_name(id));
      const len = view.getUint32(ptr, true);
      tagNames.push(new TextDecoder().decode(new Uint8Array(exports.memory.buffer, ptr + 4, len)));
    }
  };
  instantiate();
  const reference = new Reference(program);

  for (const fn of program.fns) {
    if (fn.exported) check(typeof exports[fn.name] === "function", () => `export ${fn.name} is missing`);
  }

  for (let callIndex = 0; callIndex < calls.length; callIndex++) {
    if (report.problems.length) {
      report.failedCall = callIndex - 1;
      break;
    }
    const args = calls[callIndex].args;
    const fn = { name: calls[callIndex].fn };
    const label = `${fn.name}(${args.map((a) => `${a}n`).join(", ")})`;
    const want = reference.callExport(fn.name, args);
    if (want.kind === "budget") {
      // The reference ran out of steps or finalizer slots; its state is partial, so start over.
      report.skipped++;
      reference.reset();
      instantiate();
      continue;
    }
    report.calls++;
    let got;
    let trapped = null;
    try {
      got = exports[fn.name](...args);
    } catch (err) {
      trapped = err;
    }
    if (want.kind === "trap") {
      report.traps++;
      check(trapped instanceof WebAssembly.RuntimeError, () => `${label}: expected a trap, got ${trapped ? trapped : `result ${got}`}`);
      reference.reset();
      instantiate();
      continue;
    }
    if (!check(trapped === null, () => `${label}: unexpected trap: ${trapped}`)) break;
    const tagId = exports.__ts_silk_err_tag();
    const tagName = tagId === 0 ? null : (tagNames[tagId] ?? `#${tagId}`);
    if (want.kind === "ok") {
      check(got === want.value, () => `${label}: result ${got}, reference ${want.value}`);
      check(tagName === null, () => `${label}: pending error tag ${tagName}, reference none`);
    } else {
      report.failures++;
      check(tagName === want.tag, () => `${label}: error tag ${tagName}, reference ${want.tag}`);
      check(exports.__ts_silk_err_val() === want.val, () => `${label}: error payload ${exports.__ts_silk_err_val()}, reference ${want.val}`);
      check(got === 0n, () => `${label}: a failed call returned ${got}, expected 0`);
    }
    check(exports.__ts_silk_scope_depth() === reference.finalizers.length, () => `${label}: scope depth ${exports.__ts_silk_scope_depth()}, reference ${reference.finalizers.length}`);
    for (const c of program.counters) {
      const actual = exports[`get_${c}`]();
      check(actual === reference.globals.get(c), () => `${label}: counter ${c} = ${actual}, reference ${reference.globals.get(c)}`);
    }
  }
  if (report.problems.length && report.failedCall < 0) report.failedCall = calls.length - 1;
  return report;
}

// ---- Minimizer -----------------------------------------------------------------------------------
//
// `--case=N --minimize` shrinks a diverging case: it drops calls, statements, and functions, and
// replaces expressions with their operands or a literal, keeping each change only while the same
// kind of problem remains. The result goes to stdout as a standalone repro.

const COND_KINDS = new Set(["cmp", "and", "or", "not", "truthy", "tagis"]);
const STMT_KINDS = new Set(["const", "let", "struct", "closure", "assign", "gassign", "fassign", "if", "while", "break", "continue", "return", "expr", "throw", "rethrow", "try"]);

function signature(report) {
  const first = report.problems[0];
  if (first === undefined) return null;
  if (first.startsWith("ts-silk aot exited")) return `compile:${first.split("\n")[0].replace(/`[^`]*`/g, "`_`")}`;
  if (first.startsWith("compiler crashed") || first.startsWith("compiler did not finish")) return "crash";
  if (first.startsWith("wasm-validate") || first.startsWith("WebAssembly.Module")) return "validate";
  if (first.startsWith("diagnostics section")) return `diag:${first.replace(/`[^`]*`/g, "`_`").replace(/\d+/g, "N")}`;
  if (first.startsWith("fuzzer crashed") || first.startsWith("export ")) return "internal";
  if (first.includes("expected a trap") || first.includes("unexpected trap")) return "trap";
  return "value";
}

// Every place a node can be replaced: { get, set } for a child node, { list } for a statement list.
function slots(program) {
  const out = [];
  const visit = (node) => {
    if (node === null || typeof node !== "object") return;
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (Array.isArray(value)) {
        if (value.length && value.every((v) => v && typeof v === "object" && STMT_KINDS.has(v.k))) out.push({ list: value });
        else if (key === "body" || key === "then" || key === "otherwise" || key === "handler") out.push({ list: value });
        value.forEach((child, i) => {
          if (child && typeof child === "object" && child.k) {
            if (!STMT_KINDS.has(child.k)) out.push({ get: () => value[i], set: (v) => (value[i] = v) });
            visit(child);
          }
        });
      } else if (value && typeof value === "object" && value.k) {
        out.push({ get: () => node[key], set: (v) => (node[key] = v) });
        visit(value);
      }
    }
  };
  for (const fn of program.fns) {
    out.push({ list: fn.body });
    fn.body.forEach(visit);
  }
  return out;
}

function childrenOf(node) {
  const out = [];
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (Array.isArray(value)) out.push(...value.filter((v) => v && typeof v === "object" && v.k));
    else if (value && typeof value === "object" && value.k) out.push(value);
  }
  return out;
}

function replacements(node) {
  if (STMT_KINDS.has(node.k) || node.k === "structLit") return [];
  const isCond = COND_KINDS.has(node.k);
  const kids = childrenOf(node).filter((c) => !STMT_KINDS.has(c.k) && c.k !== "structLit" && COND_KINDS.has(c.k) === isCond);
  if (isCond) {
    const constants = node.k === "truthy" && node.e.k === "lit" ? [] : [{ k: "truthy", e: lit(1n) }, { k: "truthy", e: lit(0n) }];
    return [...kids, ...constants];
  }
  if (node.k === "lit") return node.v === 0n || node.v === 1n ? [] : [lit(0n), lit(1n)];
  return [...kids, lit(0n), lit(1n)];
}

function minimize(index, workDir) {
  let { program, calls } = buildCase(index);
  const stem = path.join(workDir, `min-${index}`);
  const first = checkProgram(program, calls, stem);
  const want = signature(first);
  if (want === null) {
    console.log(`case ${index} has no divergence to minimize`);
    return 0;
  }
  let tests = 0;
  const still = (prog, list) => {
    tests++;
    let report;
    try {
      report = checkProgram(prog, list, stem);
    } catch {
      return false;
    }
    return signature(report) === want;
  };
  const clone = (prog) => structuredClone(prog);

  // Calls: keep the failing call alone if it still fails, else drop earlier calls one at a time.
  calls = calls.slice(0, first.failedCall + 1);
  if (calls.length > 1 && still(program, calls.slice(-1))) calls = calls.slice(-1);
  for (let i = calls.length - 2; i >= 0; i--) {
    const fewer = calls.filter((_, j) => j !== i);
    if (still(program, fewer)) calls = fewer;
  }

  let changed = true;
  while (changed) {
    changed = false;
    // Drop a whole function.
    for (let i = program.fns.length - 1; i >= 0; i--) {
      if (calls.some((c) => c.fn === program.fns[i].name)) continue;
      const candidate = clone(program);
      candidate.fns.splice(i, 1);
      if (still(candidate, calls)) {
        program = candidate;
        changed = true;
      }
    }
    // Drop a statement, or replace a compound statement with one of its blocks.
    for (let si = 0; si < slots(program).length; si++) {
      const slot = slots(program)[si];
      if (!slot.list) continue;
      for (let i = slot.list.length - 1; i >= 0; i--) {
        const options = [[]];
        const s = slot.list[i];
        if (s.k === "if") options.push(s.then, s.otherwise ?? []);
        if (s.k === "try") options.push(s.body);
        for (const option of options) {
          const candidate = clone(program);
          const list = slots(candidate)[si].list;
          list.splice(i, 1, ...structuredClone(option));
          if (still(candidate, calls)) {
            program = candidate;
            changed = true;
            break;
          }
        }
      }
    }
    // Replace an expression or condition with an operand or a constant.
    for (let si = 0; si < slots(program).length; si++) {
      const slot = slots(program)[si];
      if (slot.list) continue;
      const options = replacements(slot.get());
      for (let oi = 0; oi < options.length; oi++) {
        const candidate = clone(program);
        const target = slots(candidate)[si];
        target.set(structuredClone(replacements(target.get())[oi]));
        if (still(candidate, calls)) {
          program = candidate;
          changed = true;
          break;
        }
      }
    }
  }

  const final = checkProgram(program, calls, stem);
  console.log(`// Minimized case ${index} of seed ${SEED} after ${tests} compiles (${want}).`);
  console.log(`// Calls, in order: ${calls.map((c) => `${c.fn}(${c.args.map((a) => `${a}n`).join(", ")})`).join("; ")}`);
  for (const text of final.problems) console.log(`// ${text}`);
  console.log(final.source);
  return 1;
}

function main() {
  for (const [what, p] of [["ts-silk binary", tsSilkBin], ["wasm-validate", wasmValidate]]) {
    if (!existsSync(p)) {
      console.error(`${what} not found at ${p}`);
      process.exit(1);
    }
  }
  const workDir = mkdtempSync(path.join(os.tmpdir(), `ts-silk-fuzz-aot-${SEED}-`));
  if (argv.minimize) {
    if (ONLY < 0) {
      console.error("--minimize needs --case=N");
      process.exit(2);
    }
    const status = minimize(ONLY, workDir);
    rmSync(workDir, { recursive: true, force: true });
    process.exit(status);
  }
  const indices = ONLY >= 0 ? [ONLY] : Array.from({ length: CASES }, (_, i) => i);
  const totals = { assertions: 0, calls: 0, traps: 0, failures: 0, skipped: 0, ts: 0, vibe: 0 };
  const diverged = [];

  for (const index of indices) {
    let report;
    try {
      report = runCase(index, workDir);
    } catch (err) {
      report = { index, lang: "?", file: "", assertions: 0, calls: 0, traps: 0, failures: 0, skipped: 0, problems: [`fuzzer crashed: ${err.stack ?? err}`] };
    }
    for (const key of ["assertions", "calls", "traps", "failures", "skipped"]) totals[key] += report[key];
    if (report.lang === "ts" || report.lang === "vibe") totals[report.lang]++;
    if (report.problems.length) {
      diverged.push(report);
      console.log(`  ✗ case ${index} (${report.lang}) ${report.file}`);
      for (const text of report.problems) console.log(`      ${text}`);
      console.log(`      rerun: bun tests/fuzz/fuzz-aot-wasm.mjs --seed=${SEED} --case=${index} --keep`);
    }
  }

  console.log("");
  console.log("AOT Wasm differential fuzz");
  console.log(`  seed          ${SEED}`);
  if (SABOTAGE) console.log(`  sabotage      ${SABOTAGE} (the reference is wrong on purpose; divergences are expected)`);
  console.log(`  cases         ${indices.length} (${totals.ts} Effect.ts, ${totals.vibe} VibeLang)`);
  console.log(`  calls         ${totals.calls} (${totals.failures} typed failures, ${totals.traps} traps, ${totals.skipped} skipped over budget)`);
  console.log(`  assertions    ${totals.assertions}`);
  console.log(`  divergences   ${diverged.length}`);
  if (diverged.length || argv.keep) {
    console.log(`  work dir      ${workDir}`);
  } else {
    rmSync(workDir, { recursive: true, force: true });
  }
  console.log(diverged.length ? "FAIL" : "PASS");
  process.exit(diverged.length ? 1 : 0);
}

main();
