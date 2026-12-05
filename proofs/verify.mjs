#!/usr/bin/env bun
// Tier 1 formal verification gate for the ts-silk AOT compiler.
//
//   bun proofs/verify.mjs            run all three gates
//   bun proofs/verify.mjs --models   also print each full Z3 counterexample
//   Z3=/path/to/z3 bun proofs/verify.mjs
//
// Gate 1  ABI pin: every ABI constant a proof declares equals the constant in
//         src/aot/*.silk. A proof about a stale ABI fails here.
// Gate 2  Theorems: Z3 runs each proofs/*.smt2. Every `obligation` must be
//         `unsat` (no counterexample) and every `premise` / `sanity` check
//         must be `sat` (the hypotheses are satisfiable, so no obligation is
//         vacuously true).
// Gate 3  Mutation testing: each seeded bug rewrites one `; BEGIN x` ..
//         `; END x` block of a model. Z3 must refute the named obligation with
//         a counterexample (`sat`). Every block must be hit by a mutation.
//
// Exit code 0 only when all three gates pass. Works under Bun and Node >= 18.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const Z3 = process.env.Z3 || "z3";
const showModels = process.argv.includes("--models");
const TIMEOUT_SECONDS = 120;

const THEOREMS = [
  { file: "error_slot_abi.smt2", title: "Theorem 1  $err_tag/$err_val ABI bisimulates Exit<A, E>" },
  { file: "scope_lifo_unwinding.smt2", title: "Theorem 2  Effect.scoped LIFO finalizer stack" },
  { file: "service_env_scoping.smt2", title: "Theorem 3  $AppEnv service global scoping" },
  { file: "link_fixed_point_soundness.smt2", title: "Theorem 4  Link errSet fixed point and elisions" },
];

// ABI constants: name -> source file that defines it.
const ABI = {
  GLOBAL_ERR_TAG: "src/aot/compiler.silk",
  GLOBAL_ERR_VAL: "src/aot/compiler.silk",
  GLOBAL_HEAP_PTR: "src/aot/compiler.silk",
  GLOBAL_SCOPE_SP: "src/aot/compiler.silk",
  GLOBAL_ENV_BASE: "src/aot/compiler.silk",
  SCOPE_ENTRY_BYTES: "src/aot/compiler.silk",
  SCOPE_STACK_MIN_BYTES: "src/aot/compiler.silk",
  MASK_ALL: "src/aot/facts.silk",
};

// Seeded bugs. `refutes` is the obligation Z3 must answer `sat` for.
const E = "error_slot_abi.smt2";
const S = "scope_lifo_unwinding.smt2";
const V = "service_env_scoping.smt2";
const K = "link_fixed_point_soundness.smt2";
const MUTATIONS = [
  // ---- Theorem 1 ----
  { file: E, block: "catch-clear", refutes: "1.4-catchTag-selective-dispatch",
    bug: "catchTag forgets to clear $err_tag before the handler",
    code: "(define-fun catch-enter ((m M)) M m)" },
  { file: E, block: "catch-clear", refutes: "1.7-no-stale-tag-after-catch",
    bug: "stale $err_tag leaks from a handled failure into the next yield*",
    code: "(define-fun catch-enter ((m M)) M m)" },
  { file: E, block: "catch-cond", refutes: "1.4-catchTag-selective-dispatch",
    bug: "catchTag catches every tag (missing i32.eq against the tag id)",
    code: "(define-fun catch-hit ((tagId I32) (m M)) Bool (not (= (tag m) OK)))" },
  { file: E, block: "catch-cond", refutes: "1.4-catchTag-selective-dispatch",
    bug: "catchTag catches the wrong tag (i32.ne instead of i32.eq)",
    code: "(define-fun catch-hit ((tagId I32) (m M)) Bool (ite (= tagId OK) (not (= (tag m) OK)) (and (not (= (tag m) OK)) (not (= (tag m) tagId)))))" },
  { file: E, block: "catch-payload", refutes: "1.5-catchAll",
    bug: "handler receives the result slot instead of $err_val",
    code: "(define-fun catch-payload ((m M)) I64 (res m))" },
  { file: E, block: "catch-tag-local", refutes: "1.6-reraise-keeps-tag-and-payload",
    bug: "re-raise reads the tag after it was cleared",
    code: "(define-fun caught-tag ((before M) (entered M)) I32 (tag entered))" },
  { file: E, block: "fail", refutes: "1.2-fail",
    bug: "Effect.fail writes $err_val but not $err_tag",
    code: "(define-fun m-fail ((m M) (t I32) (v I64)) M (mk-m (tag m) v ZERO))" },
  { file: E, block: "fail-check", refutes: "1.3-yield-star-is-flatMap",
    bug: "yield* runs the continuation after a failed callee (missing failCheck)",
    code: "(define-fun propagates ((m M)) Bool false)" },
  { file: E, block: "succeed", refutes: "1.1-succeed",
    bug: "Effect.succeed drops its value",
    code: "(define-fun m-succeed ((m M) (a I64)) M (mk-m (tag m) (val m) ZERO))" },
  { file: E, block: "host-entry", refutes: "1.8-no-stale-tag-across-host-calls",
    bug: "exported entry does not reset $err_tag between host calls",
    code: "(define-fun m-entry ((m M)) M m)" },

  // ---- Theorem 2 ----
  { file: S, block: "close-slot", refutes: "2.3-close-step-pops-newest-first",
    bug: "$scope_close releases FIFO (oldest first) instead of LIFO",
    code: "(define-fun fin-addr ((sp Int) (mark Int) (done Int)) Int (+ mark (* SCOPE_ENTRY_BYTES done)))" },
  { file: S, block: "scoped-close", refutes: "2.6-scoped-restores-sp-on-both-paths",
    bug: "Effect.scoped skips $scope_close on typed failure",
    code: "(define-fun scoped-closes ((bodyTag Int)) Bool (= bodyTag 0))" },
  { file: S, block: "scoped-mark", refutes: "2.6-scoped-restores-sp-on-both-paths",
    bug: "Effect.scoped reads its mark after the body ran",
    code: "(define-fun scoped-mark ((spEntry Int) (spBody Int)) Int spBody)" },
  { file: S, block: "close-guard", refutes: "2.4-close-exit-exactly-once-reverse-order",
    bug: "$scope_close stops one entry early and leaks the oldest resource",
    code: "(define-fun close-done ((sp Int) (mark Int)) Bool (<= sp (+ mark SCOPE_ENTRY_BYTES)))" },
  { file: S, block: "close-pop", refutes: "2.3-close-step-pops-newest-first",
    bug: "$scope_close pops 8 bytes instead of one 16-byte entry",
    code: "(define-fun pop-sp ((sp Int)) Int (- sp 8))" },
  { file: S, block: "close-err-restore", refutes: "2.5-close-preserves-pending-failure",
    bug: "$scope_close does not restore the pending failure after finalizers",
    code: "(define-fun close-exit-tag ((saved Int) (cur Int)) Int cur)\n(define-fun close-exit-val ((saved Int) (cur Int)) Int cur)" },
  { file: S, block: "close-err-clear", refutes: "2.5-close-preserves-pending-failure",
    bug: "finalizers run with the pending failure still in $err_tag",
    code: "(define-fun fin-entry-tag ((cur Int)) Int cur)" },
  { file: S, block: "push-guard", refutes: "2.1-push-bounded-and-represented",
    bug: "$scope_push has no overflow check and writes into the heap",
    code: "(define-fun push-traps ((sp Int)) Bool false)" },
  { file: S, block: "push-store", refutes: "2.1-push-bounded-and-represented",
    bug: "$scope_push stores the resource over the closure cell",
    code: "(define-fun push-mem ((sp Int) (mem Mem) (c Int) (r Int)) Mem (store (store mem sp c) sp r))" },
  { file: S, block: "push-bump", refutes: "2.1-push-bounded-and-represented",
    bug: "$scope_push bumps $scope_sp by 8 instead of 16",
    code: "(define-fun push-sp ((sp Int)) Int (+ sp 8))" },
  { file: S, block: "acquire-guard", refutes: "2.7-acquire-registers-once-on-success-only",
    bug: "acquireRelease registers a finalizer for a failed acquire",
    code: "(define-fun registers ((acquireTag Int)) Bool true)" },

  // ---- Theorem 3 ----
  { file: V, block: "provide-restore-paths", refutes: "3.4-provide-restores-on-both-paths",
    bug: "provideService forgets to restore $AppEnv on typed failure",
    code: "(define-fun provide-restores ((bodyTag Int)) Bool (= bodyTag 0))" },
  { file: V, block: "provide-restore-paths", refutes: "3.5-nested-provide-restores-exact-prior-values",
    bug: "nested provideService leaks the inner override on typed failure",
    code: "(define-fun provide-restores ((bodyTag Int)) Bool (= bodyTag 0))" },
  { file: V, block: "provide-save", refutes: "3.4-provide-restores-on-both-paths",
    bug: "provideService saves the slot after overriding it",
    code: "(define-fun provide-saved ((G Glob) (s Int) (v Int)) Int v)" },
  { file: V, block: "provide-restore", refutes: "3.4-provide-restores-on-both-paths",
    bug: "provideService restores into the neighbouring service slot",
    code: "(define-fun provide-exit ((G Glob) (s Int) (saved Int)) Glob (store G (svc-global (+ s 1)) saved))" },
  { file: V, block: "provide-set", refutes: "3.3-provide-body-sees-override-only",
    bug: "provideService overrides service slot 0 whatever the service",
    code: "(define-fun provide-enter ((G Glob) (s Int) (v Int)) Glob (store G (svc-global 0) v))" },
  { file: V, block: "service-global", refutes: "3.1-service-globals-do-not-alias",
    bug: "service globals start at index 0 and alias $err_tag",
    code: "(define-fun svc-global ((slot Int)) Int slot)" },
  { file: V, block: "service-read", refutes: "3.2-layer-succeed-binds-one-slot",
    bug: "yield* Service reads global `slot` without GLOBAL_ENV_BASE",
    code: "(define-fun svc-read ((G Glob) (slot Int)) Int (select G slot))" },

  // ---- Theorem 4 ----
  { file: K, block: "call-check", refutes: "4.4-elided-check-never-misses-a-failure",
    bug: "unsound elision: failCheck dropped when only tag 1's bit is clear",
    code: "(define-fun call-emits-check ((errSet Mask)) Bool (not (= (bvand errSet #x0000000000000001) NONE)))" },
  { file: K, block: "dead-catch", refutes: "4.5-dead-catch-elimination-is-sound",
    bug: "dead-catchTag test looks at the neighbouring tag's bit",
    code: "(define-fun catch-is-dead ((tagId I32) (errSet Mask)) Bool (or (and (= tagId OK) (= errSet NONE)) (and (not (= tagId OK)) (bvule tagId #x0000003F) (= (bvand errSet (tagBit (bvadd tagId #x00000001))) NONE))))" },
  { file: K, block: "sole-tag", refutes: "4.6-sole-tag-elision-is-sound",
    bug: "sole-tag elision ignores that tag ids >= 64 share bit 63",
    code: "(define-fun others-cannot-escape ((tagId I32) (errSet Mask)) Bool (and (not (= tagId OK)) (= (bvand errSet (bvxor (tagBit tagId) MASK_ALL)) NONE)))" },
  { file: K, block: "catch-mask", refutes: "4.1-errPass-mask-keeps-uncaught-tags",
    bug: "catchTag(64) clears shared bit 63 and hides tags > 64 from errSet",
    code: "(define-fun catch-mask ((pass Mask) (tagId I32)) Mask (bvand pass (bvxor (tagBit tagId) MASK_ALL)))" },
  { file: K, block: "link-transfer", refutes: "4.2c-call-edge-propagates-to-caller",
    bug: "link() never adds a callee tag the caller does not already have",
    code: "(define-fun link-step ((caller Mask) (callee Mask) (pass Mask)) Mask (bvor caller (bvand callee (bvand pass caller))))" },
  { file: K, block: "link-transfer", refutes: "4.3-link-is-inflationary-and-exits-at-post-fixed-point",
    bug: "link() overwrites the caller's errSet and drops its local raises",
    code: "(define-fun link-step ((caller Mask) (callee Mask) (pass Mask)) Mask (bvand callee pass))" },
  { file: K, block: "local-raise", refutes: "4.3-link-is-inflationary-and-exits-at-post-fixed-point",
    bug: "Stage 1 does not record a local Effect.fail in errSet",
    code: "(define-fun local-step ((cur Mask) (tagId I32) (pass Mask)) Mask cur)" },
  { file: K, block: "tag-bit", refutes: "4.1-errPass-mask-keeps-uncaught-tags",
    bug: "tagBit shifts by id instead of id - 1 (tag 63 collides with ids > 64)",
    code: "(define-fun tagBit ((id I32)) Mask (ite (= id OK) NONE (bvshl #x0000000000000001 ((_ zero_extend 32) (ite (bvugt id #x00000040) #x0000003F id)))))" },
];

const failures = [];
const fail = (msg) => {
  failures.push(msg);
  console.log(`  FAIL  ${msg}`);
};

function runZ3(script) {
  const r = spawnSync(Z3, ["-smt2", "-in", `-T:${TIMEOUT_SECONDS}`], {
    input: script,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) {
    throw new Error(`cannot run z3 (${Z3}): ${r.error.message}`);
  }
  return (r.stdout || "") + (r.stderr || "");
}

// Pairs every announced check with Z3's answer. Throws on any Z3 error, any
// unannounced (check-sat), or any answer other than sat / unsat.
function parseChecks(file, script, output) {
  const announced = (script.match(/^\(echo "@check /gm) || []).length;
  const checkSats = (script.match(/^\(check-sat\)/gm) || []).length;
  if (announced !== checkSats) {
    throw new Error(`${file}: ${checkSats} (check-sat) but ${announced} @check announcements`);
  }
  const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
  const checks = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("(error") || line.startsWith("timeout")) {
      throw new Error(`${file}: z3 said: ${line}`);
    }
    const m = line.match(/^"?@check (\w+) (\S+) (sat|unsat)"?$/);
    if (!m) continue;
    const got = lines[i + 1];
    if (got !== "sat" && got !== "unsat") {
      throw new Error(`${file}: ${m[2]}: expected sat/unsat from z3, got ${JSON.stringify(got)}`);
    }
    checks.push({ kind: m[1], id: m[2], expect: m[3], got });
  }
  if (checks.length !== announced) {
    throw new Error(`${file}: z3 answered ${checks.length} of ${announced} checks`);
  }
  return checks;
}

function blocksOf(script) {
  return [...script.matchAll(/^; BEGIN (\S+)$/gm)].map((m) => m[1]);
}

function mutate(file, script, block, code) {
  const begin = `; BEGIN ${block}\n`;
  const end = `; END ${block}\n`;
  const a = script.indexOf(begin);
  const b = script.indexOf(end);
  if (a < 0 || b < a) throw new Error(`${file}: no block "${block}"`);
  const original = script.slice(a + begin.length, b);
  if (original.trim() === code.trim()) throw new Error(`${file}: mutation of "${block}" changes nothing`);
  return script.slice(0, a + begin.length) + code + "\n" + script.slice(b);
}

// Re-runs the script with (get-model) right after the refuted obligation.
function counterexample(script, id) {
  const echo = `(echo "@check obligation ${id} unsat")`;
  const at = script.indexOf(echo);
  const cs = script.indexOf("(check-sat)", at) + "(check-sat)".length;
  const marker = "@model-end";
  const out = runZ3(`${script.slice(0, cs)}\n(get-model)\n(echo "${marker}")\n${script.slice(cs)}`);
  const from = out.indexOf(`@check obligation ${id} unsat`);
  const to = out.indexOf(marker, from);
  if (from < 0 || to < 0) return "";
  return out.slice(out.indexOf("\n", out.indexOf("sat", from)) + 1, out.lastIndexOf("\n", to)).trim();
}

// One line of scalar witnesses: constants only, arrays and functions skipped.
function summarize(model) {
  const flat = model.replace(/\s+/g, " ");
  const picks = [];
  for (const m of flat.matchAll(/\(define-fun (\S+) \(\) (\([^()]*\)|\S+) ((?:\([^()]*(?:\([^()]*\)[^()]*)*\)|[^()\s]+))\)/g)) {
    if (m[2].includes("Array") || /^[A-Z0-9_]+$/.test(m[1])) continue;
    // Keep solver-chosen literals; skip define-consts echoed back as terms.
    if (!/^(#x[0-9a-f]+|\d+|\(- \d+\)|true|false|\((Success|Failure|mk-m|mk-ent) [^()]*\))$/.test(m[3])) continue;
    picks.push(`${m[1]}=${m[3]}`);
    if (picks.length === 8) break;
  }
  return picks.join(" ");
}

// ---- Gate 1: ABI pin --------------------------------------------------------
console.log("Gate 1  ABI constants pinned to src/aot");
const sources = {};
const pinned = new Set();
const scripts = Object.fromEntries(THEOREMS.map((t) => [t.file, readFileSync(join(here, t.file), "utf8")]));
for (const { file } of THEOREMS) {
  for (const m of scripts[file].matchAll(/\(define-const ([A-Z][A-Z0-9_]*) (?:Int|Mask|I32|I64) (\S+)\)/g)) {
    const [, name, literal] = m;
    if (!(name in ABI)) continue;
    const srcPath = ABI[name];
    sources[srcPath] ??= readFileSync(join(root, srcPath), "utf8");
    const s = sources[srcPath].match(new RegExp(`^(?:pub )?const ${name}: \\w+ = (\\S+)$`, "m"));
    if (!s) {
      fail(`${name}: not found in ${srcPath}`);
      continue;
    }
    const proofValue = BigInt(literal.replace(/^#x/, "0x"));
    const sourceValue = BigInt(s[1]);
    if (proofValue !== sourceValue) {
      fail(`${file}: ${name} = ${proofValue} but ${srcPath} has ${sourceValue}`);
    } else {
      pinned.add(name);
    }
  }
}
for (const name of Object.keys(ABI)) {
  if (!pinned.has(name)) fail(`${name}: no proof pins this ABI constant`);
}
console.log(`  ok    ${pinned.size}/${Object.keys(ABI).length} constants match (${[...pinned].join(", ")})`);

// ---- Gate 2: theorems -------------------------------------------------------
console.log("\nGate 2  Z3 proofs (every obligation unsat, every premise sat)");
let obligations = 0;
let premises = 0;
for (const { file, title } of THEOREMS) {
  let checks;
  try {
    checks = parseChecks(file, scripts[file], runZ3(scripts[file]));
  } catch (e) {
    fail(e.message);
    continue;
  }
  const bad = checks.filter((c) => c.got !== c.expect);
  const obl = checks.filter((c) => c.kind === "obligation");
  const pre = checks.filter((c) => c.kind !== "obligation");
  if (obl.length === 0) fail(`${file}: no obligations`);
  if (obl.some((c) => c.expect !== "unsat")) fail(`${file}: an obligation does not expect unsat`);
  if (pre.some((c) => c.expect !== "sat")) fail(`${file}: a premise does not expect sat`);
  // Every obligation needs a satisfiable premise in front of it.
  const premised = new Set(pre.map((c) => c.id.split("-")[0]));
  for (const c of obl) {
    if (!premised.has(c.id.split("-")[0])) fail(`${file}: obligation ${c.id} has no premise check`);
  }
  for (const c of bad) {
    fail(`${file}: ${c.kind} ${c.id}: expected ${c.expect}, z3 says ${c.got}`);
  }
  obligations += obl.length;
  premises += pre.length;
  console.log(`  ${bad.length ? "FAIL" : "ok  "}  ${title}`);
  for (const c of obl) console.log(`          ${c.got.padEnd(5)} ${c.id}`);
}

// ---- Gate 3: mutation testing ----------------------------------------------
console.log("\nGate 3  Mutation testing (Z3 must refute every seeded bug)");
let refuted = 0;
const hit = new Set();
for (const m of MUTATIONS) {
  const label = `${m.file.replace(".smt2", "")}/${m.block}`;
  try {
    const mutated = mutate(m.file, scripts[m.file], m.block, m.code);
    const checks = parseChecks(m.file, mutated, runZ3(mutated));
    const target = checks.find((c) => c.kind === "obligation" && c.id === m.refutes);
    if (!target) throw new Error(`${m.file}: no obligation "${m.refutes}"`);
    if (target.got !== "sat") {
      fail(`SURVIVED ${label}: ${m.bug} (obligation ${m.refutes} still ${target.got})`);
      continue;
    }
    const model = counterexample(mutated, m.refutes);
    if (!model.includes("define-fun")) {
      fail(`${label}: z3 said sat but produced no counterexample model`);
      continue;
    }
    refuted++;
    hit.add(`${m.file}/${m.block}`);
    console.log(`  ok    refuted  ${m.bug}`);
    console.log(`          ${m.refutes}: sat  ${summarize(model)}`);
    if (showModels) console.log(model.replace(/^/gm, "            "));
  } catch (e) {
    fail(`${label}: ${e.message}`);
  }
}
for (const { file } of THEOREMS) {
  for (const block of blocksOf(scripts[file])) {
    if (!hit.has(`${file}/${block}`)) fail(`${file}: block "${block}" has no refuted mutation`);
  }
  if (!MUTATIONS.some((m) => m.file === file)) fail(`${file}: no mutations`);
}
if (MUTATIONS.length < 12) fail(`only ${MUTATIONS.length} mutations, need at least 12`);

// ---- Summary ----------------------------------------------------------------
console.log("\nSummary");
console.log(`  theorems     ${THEOREMS.length} files, ${obligations} obligations unsat, ${premises} premises sat`);
console.log(`  mutations    ${refuted}/${MUTATIONS.length} seeded bugs refuted with a counterexample`);
if (failures.length) {
  console.log(`\nFAILED: ${failures.length} problem(s)`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log("\nPASS: all obligations proved, all seeded bugs refuted");
