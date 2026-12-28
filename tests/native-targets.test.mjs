import assert from "node:assert/strict";
import test from "node:test";
import { nativeTarget, TARGETS } from "../scripts/native-targets.mjs";

test("every package has a unique platform and target triple", () => {
  assert.ok(TARGETS.length > 0);
  assert.equal(new Set(TARGETS.map(t => t.triple)).size, TARGETS.length);
  for (const target of TARGETS) {
    assert.equal(nativeTarget(target.os, target.cpu), target);
    assert.equal(target.exe, target.os === "win32" ? "ts-silk.exe" : "ts-silk");
  }
});

test("unsupported hosts cannot produce an empty successful pack", () => {
  assert.throws(() => nativeTarget("unsupported", "arm64"), /Unsupported platform unsupported-arm64/);
});
