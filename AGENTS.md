# ts-silk Agent Instructions

## Reference Repositories
- **Phase 1 Port Source:** `/Users/williamcory/effect-tsgo/typescript-go`
- **Phase 3 AOT Reference (VibeLang):** `/Users/williamcory/vibelang/typescript/tsc/internal/vibelangaot` and `/Users/williamcory/vibelang/docs/research/bun-aot-effect-elimination.md`
- **Silk Compiler & Stdlib Source:** `/Users/williamcory/silk`
- **Silk Toolchain:** `/Users/williamcory/.silk/bin/silk`

## Rules
1. **Phase 1 fidelity:** Keep Phase 1 code faithful to `typescript-go`'s structure, naming, and algorithms ("Go-style in Silk") so we can easily diff and verify correctness before Phase 2's idiomatic rewrite.
2. **No workarounds for Silk bugs:** If `silk` has a compiler bug, ICE, wrong borrow/type error, or missing stdlib capability, file an issue on `silk-lang/silk` (identifying as an AI agent) and fix it via a clean PR from `/Users/williamcory/silk`.
3. **Always run `silk check` and `silk test`** after every module addition or edit.
4. **Keep commits clean and atomic** by package/feature.
