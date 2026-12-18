#!/usr/bin/env bun
// Robustness fuzzer for the ts-silk scanner and parser.
//
// Generates adversarial TypeScript and VibeLang inputs and runs `ts-silk check` and `ts-silk emit`
// on each one with a timeout. Any input is allowed to be rejected. No input may crash the process
// (SIGSEGV, SIGTRAP, SIGABRT, SIGBUS, SIGILL, or an exit status other than 0 or 1) or hang it.
//
//   bun tests/fuzz/fuzz-parser-scanner.mjs [--cases=200] [--seed=20261205] [--case=N]
//                                          [--timeout=10000] [--keep] [--deep]
//
// --case=N reruns one input of a seed. --keep keeps the work directory. A failing input is always
// kept and its path printed. Exit status is 1 on any crash or hang.
//
// Nesting depth: the default run nests at most 400 levels and chains at most 3000 links. ts-silk
// overflows its native stack (SIGSEGV) past roughly 1500 levels, which is recorded as bug 1 in
// tests/fuzz/FOUND_BUGS.md. --deep generates 3000 to 20000 levels and reproduces that crash; it
// must pass once the bug is fixed, and the default limits can then go.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { releaseBinary } from "../../scripts/native-targets.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const tsSilkBin = process.env.TS_SILK_BIN ?? releaseBinary(root);

const argv = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
  if (!m) {
    console.error(`unknown argument: ${a}`);
    process.exit(2);
  }
  argv[m[1]] = m[2] ?? "1";
}
const CASES = Number(argv.cases ?? 200);
const SEED = Number(argv.seed ?? 20261205) >>> 0;
const ONLY = argv.case === undefined ? -1 : Number(argv.case);
const TIMEOUT_MS = Number(argv.timeout ?? 10000);
const DEEP = argv.deep !== undefined;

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
}

// ---- Corpus --------------------------------------------------------------------------------------

// Real programs to mutate: the AOT examples, the differential fixtures, and a built-in sample that
// covers syntax the fixtures do not.
const SAMPLE = `import { Effect, Layer } from "effect";
import type { Foo } from "./foo";
export interface Shape<T extends object = {}> { readonly kind: "circle" | "square"; size?: number; [key: string]: unknown; }
type Mapped<T> = { [K in keyof T]?: T[K] extends infer U ? U[] : never };
enum Color { Red = 1, Green = Red << 1, Blue = "blue".length }
abstract class Base<T> implements Shape<T> {
  static #count = 0;
  private readonly items: Map<string, T[]> = new Map();
  constructor(public kind: "circle" | "square", protected size = 1) {}
  get total(): number { return this.items.size ?? 0; }
  abstract area(): number;
  async *walk(): AsyncGenerator<T, void, undefined> { for await (const x of this.source()) yield x; }
}
const tpl = \`a\${1 + \`b\${[1, 2, 3].map((x) => x ** 2).join(",")}c\`}d\`;
const re = /ab+c[\\]/]*\\//gi;
const big = 0xFFn + 1_000n + 0b1010n, num = 1e-7 + .5 + 0o17;
label: for (let i = 0, j = 10; i < j; i++, j--) { if (i % 2) continue label; else break; }
function over(a: number): number;
function over(a: string, ...rest: unknown[]): string;
function over(a: any) { return a satisfies unknown as typeof a; }
const obj = { a, b: 2, ["c" + 1]: 3, ...rest, get d() { return 4; }, async e() {}, *f() {} };
const { x, y: [z = 1, ...w], ...others } = obj as any;
try { throw new Error("x"); } catch { } finally { void 0; }
switch (typeof x) { case "string": default: break; }
declare module "m" { export function f<const T>(x: T): asserts x is NonNullable<T>; }
namespace N.M { export const v = <T,>(x: T) => x!; }
@decorator class D { @prop accessor field?: string; }
export default async function* () { yield* other(); await using r = res(); }
`;

function loadCorpus() {
  const files = [];
  const dirs = ["examples/effect-pricing", "examples/effect-edge-cases", "examples/vibelang-fib", "testdata/diff"];
  for (const dir of dirs) {
    const full = path.join(root, dir);
    if (!existsSync(full)) continue;
    for (const name of readdirSync(full).sort()) {
      if (name.endsWith(".ts") || name.endsWith(".vibe")) {
        files.push({ name, ext: path.extname(name), text: readFileSync(path.join(full, name), "utf8") });
      }
    }
  }
  files.push({ name: "<sample>", ext: ".ts", text: SAMPLE });
  return files;
}

const TOKENS = [
  "function", "const", "let", "var", "class", "interface", "type", "enum", "namespace", "module", "declare", "abstract",
  "import", "export", "default", "from", "as", "satisfies", "if", "else", "for", "while", "do", "switch", "case", "break",
  "continue", "return", "throw", "try", "catch", "finally", "new", "delete", "typeof", "void", "in", "of", "instanceof",
  "async", "await", "yield", "yield*", "function*", "extends", "implements", "keyof", "infer", "readonly", "unique",
  "is", "asserts", "get", "set", "static", "public", "private", "protected", "accessor", "using", "this", "super",
  "null", "undefined", "true", "false", "never", "unknown", "any", "number", "string", "boolean", "symbol", "bigint", "object",
  "effect", "error", "service", "match", "test",
  "{", "}", "(", ")", "[", "]", "<", ">", ";", ",", ".", "...", "?.", "?", ":", "=>", "=", "==", "===", "!=", "!==",
  "+", "-", "*", "/", "%", "**", "++", "--", "<<", ">>", ">>>", "&", "|", "^", "~", "!", "&&", "||", "??",
  "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??=", "@", "#", "`", "${",
  "x", "y", "foo", "T", "Effect", "Effect.gen", "0", "1", "1.5", "0x1F", "1n", "1e9", '"s"', "'c'", "`t`", "/re/g", "\n", "\n",
];

const WEIRD = [
  "\\u{110000}", "\\u{}", "\\u{1F600}", "\\uD800", "\\uDC00\\uD800", "\\u12", "\\x", "\\xZ1", "\\0", "\\08", "\\777", "\\\n", "\\\r\n",
  "\\u{00000000000041}", "\\u{FFFFFFFFFFFF}", " ", " ", "﻿", " ", "​", "\u0000", "\u0085", "\u{1F600}", "\u{10FFFF}",
  "\\", "\\\\", "\\'", '\\"', "\\`", "\\$", "\\{", "\t", "\v", "\f", "\r", "\r\n", "é", "ℵ", "𝒳", "́", "‍",
];

// ---- Generators ----------------------------------------------------------------------------------
// Each returns a string, or a Uint8Array when the input is not valid UTF-8.

function depth(r) {
  return r.pick(DEEP ? [3000, 5000, 20000] : [8, 32, 64, 128, 200, 300, 400]);
}

const GENERATORS = {
  nestedParens(r) {
    const n = depth(r);
    const close = r.chance(0.3) ? r.int(n) : n;
    return `const v = ${"(".repeat(n)}1${")".repeat(close)};\n`;
  },
  nestedBlocks(r) {
    const n = depth(r);
    const open = r.pick(["{", "{ if (x) ", "{ while (x) {", "{ function f() ", "{ try "]);
    return `function f(x: number) ${open.repeat(n)}${r.chance(0.3) ? "" : "}".repeat(r.chance(0.3) ? r.int(n) : n)}\n`;
  },
  nestedGenerics(r) {
    const n = depth(r);
    const close = r.chance(0.3) ? r.int(n + 1) : n;
    const form = r.int(4);
    if (form === 0) return `type T = ${"Array<".repeat(n)}number${">".repeat(close)};\n`;
    if (form === 1) return `const v = f${"<A".repeat(n)}${">".repeat(close)}(1);\n`;
    if (form === 2) return `let v: ${"Map<string, ".repeat(n)}number${">".repeat(close)};\n`;
    return `function f${"<T extends Array".repeat(n)}${">".repeat(close)}() {}\n`;
  },
  nestedBrackets(r) {
    const n = depth(r);
    const [open, shut] = r.pick([["[", "]"], ["{ a: ", " }"], ["(x) => ", ""], ["x ? ", " : 0"], ["!", ""], ["-", ""], ["new ", ""], ["f(", ")"], ["typeof ", ""], ["await ", ""], ["x = ", ""], ["a.b[", "]"]]);
    return `const v = ${open.repeat(n)}1${r.chance(0.25) ? "" : shut.repeat(n)};\n`;
  },
  nestedTypes(r) {
    const n = depth(r);
    const [open, shut] = r.pick([["(", ")"], ["[", "]"], ["{ a: ", " }"], ["() => ", ""], ["keyof ", ""], ["readonly ", "[]"], ["T extends U ? ", " : never"], ["", "[]"], ["", " | 1"], ["`${", "}`"]]);
    return `type T = ${open.repeat(n)}number${r.chance(0.25) ? "" : shut.repeat(n)};\n`;
  },
  nestedTemplates(r) {
    const n = r.pick(DEEP ? [3000, 5000] : [4, 16, 64, 128]);
    const close = r.chance(0.4) ? r.int(n) : n;
    return `const t = ${"`a${".repeat(n)}1${"}b`".repeat(close)};\n`;
  },
  longChains(r) {
    const n = r.pick(DEEP ? [8000, 30000] : [100, 1000, 3000]);
    const form = r.int(5);
    if (form === 0) return `const v = 1${" + 1".repeat(n)};\n`;
    if (form === 1) return `const v = a${".b".repeat(n)};\n`;
    if (form === 2) return `const v = f${"()".repeat(n)};\n`;
    if (form === 3) return `type T = 1${" | 1".repeat(n)};\n`;
    return `${"if (x) {} else ".repeat(n)}{}\n`;
  },
  unterminated(r) {
    const body = () => {
      let s = "";
      for (let i = r.int(12); i > 0; i--) s += r.chance(0.3) ? r.pick(WEIRD) : r.pick(TOKENS) + " ";
      return s;
    };
    const forms = [
      () => `const s = "${body()}`,
      () => `const s = '${body()}`,
      () => `const s = \`${body()}`,
      () => `const s = \`a\${${body()}`,
      () => `const s = \`a\${\`b\${${body()}`,
      () => `/* ${body()}`,
      () => `/** @param {${body()}`,
      () => `const r = /${body()}`,
      () => `const r = /[${body()}`,
      () => `const s = "abc\\`,
      () => `const s = 'a\nb';`,
      () => `// ${body()}\\`,
      () => `const x = <div attr="${body()}`,
      () => `#!${body()}`,
      () => `const s = "a" + '${body()}\n"; /* ${body()}`,
    ];
    return r.pick(forms)() + (r.chance(0.3) ? "\n" : "");
  },
  weirdEscapes(r) {
    const parts = [];
    for (let i = r.range(1, 8); i > 0; i--) {
      const w = () => r.pick(WEIRD);
      parts.push(
        r.pick([
          () => `const s${i} = "${w()}${w()}${w()}";`,
          () => `const s${i} = '${w()}${w()}';`,
          () => `const s${i} = \`${w()}\${${w()}}${w()}\`;`,
          () => `const r${i} = /${w()}[${w()}]${w()}/${r.pick(["g", "u", "v", "gimsuyd", "zz", ""])};`,
          () => `const a${w()}b${i} = 1;`,
          () => `let ${w()}${i} = ${w()};`,
          () => `x${i}.${w()};`,
          () => `// ${w()}${w()}\n/* ${w()} */`,
          () => `"use strict${w()}";`,
          () => `const \\u{${r.pick(["61", "110000", "", "D800", "zz", "0000061"])}}${i} = 1;`,
          () => `var \\u0${r.pick(["061", "0", "xyz", ""])} = 1;`,
        ])(),
      );
    }
    return parts.join(r.pick(["\n", " ", "\r\n", " "]));
  },
  numbers(r) {
    const lits = ["0x", "0b", "0o", "0b12", "0o8", "0xG", "1e", "1e+", "1e-", "1__0", "1_", "_1", "0_1", "1.e3", "1..toString()", ".5.5", "0.0.0", "08", "09.5", "0n", "1.5n", "1e3n", "0x1Fn", "00n", "1_000_000", "9".repeat(400), "0." + "0".repeat(400) + "1", "1e999", "1e-999", "0x" + "F".repeat(300), "0b" + "1".repeat(300), "1n".repeat(3), "3in x", "1.toFixed()", "0xFFFFFFFFFFFFFFFFFF", "1_e5", "1e_5", "0B1", "0X1", "0O1", "1.0_0", "4.e", "5.E+", "0e0", "0x1p3", "1px", "1 "];
    const out = [];
    for (let i = r.range(1, 10); i > 0; i--) out.push(`const n${i} = ${r.pick(lits)}${r.chance(0.2) ? r.pick(lits) : ""};`);
    return out.join("\n") + "\n";
  },
  tokenSoup(r) {
    let s = "";
    for (let i = r.range(5, 300); i > 0; i--) s += r.pick(TOKENS) + r.pick([" ", " ", "", "\n"]);
    return s;
  },
  balancedSoup(r) {
    // Token soup with matched brackets, so the parser gets deep into each construct.
    const gen = (d) => {
      let s = "";
      for (let i = r.range(1, 6); i > 0; i--) {
        if (d > 0 && r.chance(0.35)) {
          const [o, c] = r.pick([["(", ")"], ["{", "}"], ["[", "]"], ["<", ">"], ["`${", "}`"], ["/*", "*/"]]);
          s += `${o} ${gen(d - 1)} ${c} `;
        } else {
          s += r.pick(TOKENS) + " ";
        }
      }
      return s;
    };
    return gen(r.range(2, 7));
  },
  randomBytes(r) {
    const n = r.range(1, 400);
    const bytes = new Uint8Array(n);
    const ascii = r.chance(0.5);
    for (let i = 0; i < n; i++) bytes[i] = ascii ? r.range(1, 127) : r.int(256);
    return bytes;
  },
  invalidUtf8(r, corpus) {
    // A real file with broken UTF-8 spliced in: lone continuation bytes, overlong forms, encoded
    // surrogates, truncated sequences, and values past U+10FFFF.
    const base = Buffer.from(r.pick(corpus).text.slice(0, 1500), "utf8");
    const bad = [[0x80], [0xbf], [0xc0, 0xaf], [0xe0, 0x80, 0xaf], [0xed, 0xa0, 0x80], [0xed, 0xbf, 0xbf], [0xf4, 0x90, 0x80, 0x80], [0xf8, 0x88, 0x80, 0x80, 0x80], [0xe2, 0x82], [0xf0, 0x9f], [0xff], [0xfe, 0xff], [0xc3], [0x00]];
    const chunks = [];
    let pos = 0;
    for (let i = r.range(1, 6); i > 0; i--) {
      const at = r.range(pos, base.length);
      chunks.push(base.subarray(pos, at), Buffer.from(r.pick(bad)));
      pos = at;
    }
    chunks.push(base.subarray(pos));
    return new Uint8Array(Buffer.concat(chunks));
  },
  mutatedFixture(r, corpus) {
    let text = r.pick(corpus).text;
    const at = () => r.int(text.length + 1);
    const span = () => {
      const a = at();
      return [a, Math.min(text.length, a + r.range(1, r.pick([2, 8, 40, 200])))];
    };
    for (let i = r.range(1, 8); i > 0; i--) {
      const kind = r.int(11);
      const [a, b] = span();
      if (kind === 0) text = text.slice(0, a) + text.slice(b); // delete a span
      else if (kind === 1) text = text.slice(0, a) + text.slice(a, b).repeat(r.range(2, 5)) + text.slice(b); // repeat a span
      else if (kind === 2) text = text.slice(0, a) + r.pick(TOKENS) + text.slice(a); // insert a token
      else if (kind === 3) text = text.slice(0, a) + r.pick(WEIRD) + text.slice(a); // insert an odd character
      else if (kind === 4) text = text.slice(0, a); // truncate
      else if (kind === 5) text = text.slice(0, a) + r.pick(["(", ")", "{", "}", "[", "]", "<", ">", '"', "'", "`", "/*", "*/", "//", "${", "\\"]) + text.slice(a); // unbalance
      else if (kind === 6) {
        const [c, d] = span(); // move a span
        const piece = text.slice(c, d);
        text = text.slice(0, c) + text.slice(d);
        const to = r.int(text.length + 1);
        text = text.slice(0, to) + piece + text.slice(to);
      } else if (kind === 7) text = text.slice(0, a) + String.fromCharCode(r.range(1, 126)) + text.slice(a + 1); // replace a character
      else if (kind === 8) text = text.replace(/[{}()[\];,]/g, (ch) => (r.chance(0.08) ? "" : ch)); // drop punctuation
      else if (kind === 9) text = text.slice(b) + text.slice(0, b); // rotate
      else text = text.replace(/\b(const|let|function|return|if|while|export|interface)\b/g, (w) => (r.chance(0.15) ? r.pick(TOKENS) : w)); // swap keywords
    }
    return text;
  },
  splicedFixtures(r, corpus) {
    const a = r.pick(corpus).text;
    const b = r.pick(corpus).text;
    const cut = (t) => t.slice(r.int(t.length), r.int(t.length) + r.range(10, 600));
    return cut(a) + cut(b) + cut(a) + cut(SAMPLE);
  },
  edgeFiles(r) {
    return r.pick([
      "",
      " ",
      "\n",
      "﻿",
      "﻿﻿",
      ";",
      "}",
      ")",
      "<",
      "</",
      "<<<<<<< HEAD\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> branch\n",
      "#!/usr/bin/env node\n#!again\n",
      "export",
      "import",
      "import(",
      "import.meta.",
      "new.target",
      "class",
      "class {",
      "class A extends",
      "function",
      "function*",
      "async",
      "=>",
      "() =>",
      "x => {",
      "a ? b :",
      "a ?. [",
      "@",
      "@@a class B {}",
      "#x in y",
      "yield",
      "await",
      "let let = 1",
      "var yield, await, async, of, type, as;",
      "type type = type;",
      "for (;;",
      "for (const x of",
      "for await (",
      "if (",
      "do",
      "do {} while",
      "switch (x) { case",
      "try",
      "try {} catch (",
      "label: label: label:",
      "return",
      "throw",
      "enum E {",
      "enum E { A = ",
      "interface I { (",
      "interface I { new <",
      "interface I { [",
      "type T = {",
      "type T = [",
      "type T = (",
      "type T = <",
      "type T = `${",
      "type T = typeof import(",
      "let x: asserts",
      "let x: unique",
      "let x: infer",
      "declare",
      "declare global {",
      "namespace",
      "namespace A.B.",
      "module 'm' {",
      "export =",
      "export * as",
      "export { a as",
      "import x, {",
      "import type",
      "import x = require(",
      "error",
      "error E {",
      "effect function",
      "effect function f(",
      "export effect",
      "service S {",
      "catch (e) => match {",
      "try f(",
      "x<y>(",
      "x<y>>z",
      "a<b<c<d<e",
      "a < b > c",
      "<T>(x)",
      "<T,>(x) =>",
      "<div>",
      "<div></div>",
      "</>",
      "a\n++\nb",
      "a\n/b/g",
      "a = b\n(c)",
      "x\n`t`",
      "1 /* \n */ 2",
      "<!-- html comment\n--> also",
      "0 ?? 1 || 2",
      "a ** -b ** c",
      "-a ** b",
      "({ a = 1 })",
      "({ a: 1 } = ",
      "[a, ...b, c] = d",
      "({ ...a, ...b } = c)",
      "async () => await",
      "async function* f() { yield* await yield }",
      "function f(a, a, ...b, c) {}",
      "function f(this, this: T) {}",
      "class A { constructor(); constructor() {} get x(a) {} set x() {} }",
      "class A { static { await } static static static }",
      "class A { #a; #a; get #a() {} }",
      "x = { get: 1, set: 2, async: 3, get get() {}, set set(v) {}, async async() {} }",
    ]);
  },
};

const GENERATOR_NAMES = Object.keys(GENERATORS);

function buildInput(index, corpus) {
  const r = new Rand(caseSeed(SEED, index));
  // Round-robin over the generators so a default run covers every one of them.
  const name = GENERATOR_NAMES[index % GENERATOR_NAMES.length];
  const content = GENERATORS[name](r, corpus);
  const ext = r.chance(0.25) ? ".vibe" : ".ts";
  return { name, ext, content };
}

// ---- Harness -------------------------------------------------------------------------------------

function classify(result) {
  if (result.error && result.error.code === "ETIMEDOUT") return `hang (no exit within ${TIMEOUT_MS} ms)`;
  if (result.error) return `spawn error: ${result.error.message}`;
  if (result.signal) return `crash (${result.signal})`;
  if (result.status !== 0 && result.status !== 1) return `crash (exit status ${result.status})`;
  return null;
}

function main() {
  if (!existsSync(tsSilkBin)) {
    console.error(`ts-silk binary not found at ${tsSilkBin}. Run \`silk build --release\` first.`);
    process.exit(1);
  }
  const corpus = loadCorpus();
  const workDir = mkdtempSync(path.join(os.tmpdir(), `ts-silk-fuzz-parser-${SEED}-`));
  const indices = ONLY >= 0 ? [ONLY] : Array.from({ length: CASES }, (_, i) => i);
  const perGenerator = new Map(GENERATOR_NAMES.map((n) => [n, 0]));
  const outcomes = { accepted: 0, rejected: 0 };
  const failures = [];
  let runs = 0;
  let bytes = 0;
  let slowest = { ms: 0, label: "" };

  for (const index of indices) {
    const input = buildInput(index, corpus);
    perGenerator.set(input.name, perGenerator.get(input.name) + 1);
    const file = path.join(workDir, `input-${index}-${input.name}${input.ext}`);
    writeFileSync(file, input.content);
    bytes += typeof input.content === "string" ? Buffer.byteLength(input.content) : input.content.length;
    let failed = false;
    for (const command of ["check", "emit"]) {
      const started = performance.now();
      const result = spawnSync(tsSilkBin, [command, file], { timeout: TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, killSignal: "SIGKILL" });
      const elapsed = performance.now() - started;
      if (elapsed > slowest.ms) slowest = { ms: elapsed, label: `${command} on input ${index}, ${input.name}` };
      runs++;
      const verdict = classify(result);
      if (verdict) {
        failed = true;
        failures.push({ index, name: input.name, command, verdict, file });
        console.log(`  ✗ input ${index} (${input.name}) ts-silk ${command}: ${verdict}`);
        console.log(`      file:  ${file}`);
        console.log(`      rerun: bun tests/fuzz/fuzz-parser-scanner.mjs --seed=${SEED} --case=${index} --keep`);
      } else if (result.status === 0) outcomes.accepted++;
      else outcomes.rejected++;
    }
    if (!failed && !argv.keep) rmSync(file, { force: true });
  }

  const crashes = failures.filter((f) => f.verdict.startsWith("crash")).length;
  const hangs = failures.filter((f) => f.verdict.startsWith("hang")).length;
  console.log("");
  console.log("Parser and scanner robustness fuzz");
  console.log(`  seed        ${SEED}${DEEP ? " (--deep: nesting past the documented stack limit)" : ""}`);
  console.log(`  inputs      ${indices.length} (${bytes} bytes; ${[...perGenerator].filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(", ")})`);
  console.log(`  runs        ${runs} (check + emit; ${outcomes.accepted} exit 0, ${outcomes.rejected} exit 1; slowest ${Math.round(slowest.ms)} ms: ${slowest.label})`);
  console.log(`  crashes     ${crashes}`);
  console.log(`  hangs       ${hangs}`);
  if (failures.length - crashes - hangs) console.log(`  other       ${failures.length - crashes - hangs}`);
  if (failures.length || argv.keep) console.log(`  work dir    ${workDir}`);
  else rmSync(workDir, { recursive: true, force: true });
  console.log(failures.length ? "FAIL" : "PASS");
  process.exit(failures.length ? 1 : 0);
}

main();
