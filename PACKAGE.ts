import { Smithers as S } from "@smthrs/targets";

const silk = S.Host.bin("silk");
const bun = S.Host.bin("bun");
const z3 = S.Host.bin("z3");

const sources = S.Filegroup({
  srcs: S.glob([
    "silk.toml",
    "package.json",
    "UPSTREAM_TSGO_COMMIT",
    "src/**/*.silk",
    "bin/**/*",
    "examples/**/*",
    "proofs/**/*",
    "tests/**/*",
    "testdata/**/*",
    "scripts/**/*",
  ]),
});

export const silk_check = S.Shell({
  summary: "Type-check and borrow-check all Silk modules",
  shell: "silk check",
  data: [sources],
  tools: [silk],
  kinds: ["lint", "check"],
});

export const silk_test = S.Shell({
  summary: "Run all ts-silk Silk unit tests (Phase 1, Phase 2, Phase 3)",
  shell: "silk test",
  data: [sources],
  tools: [silk],
  kinds: ["test"],
});

export const silk_release = S.Shell({
  summary: "Build release ts-silk native binary",
  shell: "silk build --release",
  data: [sources],
  tools: [silk],
  kinds: ["build"],
});

export const formal_proofs = S.Shell({
  summary: "Verify all 4 Z3 SMT-LIB2 proofs (32 obligations, 36 seeded bug mutations)",
  shell: "bun proofs/verify.mjs",
  data: [sources],
  tools: [bun, z3],
  kinds: ["test"],
});

export const e2e_tests = S.Shell({
  summary: "Run 53 cross-runtime CLI, emit, NPM, and Wasm E2E tests",
  shell: "silk build --release && bun tests/e2e/e2e.test.mjs && node tests/e2e/e2e.test.mjs",
  data: [sources],
  tools: [silk, bun],
  kinds: ["test"],
});

export const fuzz_aot_wasm = S.Shell({
  summary: "Differential AOT-to-Wasm fuzzer (150 randomized Effect.ts/VibeLang programs)",
  shell: "silk build --release && bun tests/fuzz/fuzz-aot-wasm.mjs",
  data: [sources],
  tools: [silk, bun],
  kinds: ["test"],
});

export const fuzz_parser_scanner = S.Shell({
  summary: "Adversarial parser/scanner crash & hang fuzzer (200 inputs)",
  shell: "silk build --release && bun tests/fuzz/fuzz-parser-scanner.mjs",
  data: [sources],
  tools: [silk, bun],
  kinds: ["test"],
});

export const wasm_examples = S.Shell({
  summary: "Compile Effect.ts & VibeLang examples to WebAssembly and verify 575 assertions",
  shell: "silk build --release && bun examples/run-examples.mjs",
  data: [sources],
  tools: [silk, bun],
  kinds: ["test"],
});

export const npm_pack_check = S.Shell({
  summary: "Stage platform NPM binary package and verify launcher",
  shell: "bun scripts/pack-npm.mjs && node bin/ts-silk.mjs check examples/effect-pricing/pricing.ts",
  data: [sources],
  tools: [silk, bun],
  kinds: ["test"],
});

export const ts_sync_check = S.Shell({
  summary: "Inspect upstream microsoft/typescript-go commits since UPSTREAM_TSGO_COMMIT",
  shell: "bun scripts/sync-typescript.mjs",
  data: [sources],
  tools: [bun],
  kinds: ["check"],
});

export const ci = S.Group({
  summary: "Full ts-silk CI suite (Silk + Z3 Proofs + E2E + Fuzz + Wasm Examples + NPM)",
  deps: [
    silk_check,
    silk_test,
    silk_release,
    formal_proofs,
    e2e_tests,
    fuzz_aot_wasm,
    fuzz_parser_scanner,
    wasm_examples,
    npm_pack_check,
    ts_sync_check,
  ],
});
