// Child-process Wasm runner for the e2e suite. Runs under both `node` and `bun`.
//
//   <runtime> wasm-runner.mjs <module.wasm> '<calls JSON>'
//
// Each call is { fn, args: ["123", ...] }. Arguments are decimal strings passed as BigInt (i64).
// Prints one JSON object: module metadata plus, per call, the observed return value, the pending
// error tag and payload, any struct payload fields, and the finalizer-stack depth after the call.
import { readFileSync } from "node:fs";

const [wasmPath, callsJson] = process.argv.slice(2);
const calls = JSON.parse(callsJson ?? "[]");
const bytes = readFileSync(wasmPath);
const module = new WebAssembly.Module(bytes);
const imports = WebAssembly.Module.imports(module);
const x = new WebAssembly.Instance(module, {}).exports;
const view = () => new DataView(x.memory.buffer);
const str = (ptr) => {
  const p = Number(ptr);
  const len = view().getUint32(p, true);
  return new TextDecoder().decode(new Uint8Array(x.memory.buffer, p + 4, len));
};
const show = (v) => (typeof v === "bigint" ? `${v}n` : v === undefined ? null : v);

const tags = {};
for (let id = 1; id <= x.__ts_silk_err_tag_count(); id++) tags[str(x.__ts_silk_err_tag_name(id))] = id;
const services = [];
for (let slot = 0; slot < x.__ts_silk_service_count(); slot++) services.push(str(x.__ts_silk_service_name(slot)));
const diagnostics = WebAssembly.Module.customSections(module, "ts-silk.diagnostics")
  .map((b) => new TextDecoder().decode(b).trim())
  .filter(Boolean);

const results = calls.map(({ fn, args = [], fields = 0 }) => {
  let value = null;
  let trap = null;
  try {
    value = show(x[fn](...args.map(BigInt)));
  } catch (e) {
    trap = String(e?.message ?? e);
  }
  const tag = x.__ts_silk_err_tag();
  const payload = tag === 0 ? null : x.__ts_silk_err_val();
  // `fields` > 0: the payload is a struct pointer; read that many i64 fields.
  const payloadFields = [];
  for (let i = 0; tag !== 0 && i < fields; i++) payloadFields.push(show(view().getBigInt64(Number(payload) + i * 8, true)));
  return { fn, args, value, trap, tag, payload: show(payload), payloadFields, scopeDepth: x.__ts_silk_scope_depth() };
});

console.log(
  JSON.stringify({
    runtime: typeof Bun !== "undefined" ? "bun" : "node",
    imports: imports.length,
    exports: WebAssembly.Module.exports(module).map((e) => e.name),
    tags,
    services,
    diagnostics,
    results,
  }),
);
