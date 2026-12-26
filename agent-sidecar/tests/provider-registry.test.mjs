import assert from "node:assert/strict";
import test from "node:test";
import {
  getProvider,
  listProviders,
  listRegisteredProviders,
  registerProvider,
} from "../src/providers/index.mjs";

test("built-ins register pi, cursor, claude, codex (pi first, cursor fallback)", () => {
  const ids = listRegisteredProviders().map((p) => p.id);
  assert.equal(ids[0], "pi");
  assert.deepEqual([...ids].sort(), ["claude", "codex", "cursor", "pi"]);
  assert.equal(getProvider("PI").id, "pi", "lookup is case-insensitive");
  assert.equal(getProvider("nope"), null);
});

test("listProviders shape: id, provider, label, kind, available, default", () => {
  for (const p of listProviders()) {
    assert.equal(p.provider, p.id);
    assert.equal(typeof p.label, "string");
    assert.equal(typeof p.kind, "string");
    assert.equal(typeof p.available, "boolean");
    assert.equal(typeof p.default, "boolean");
  }
  assert.equal(listProviders().find((p) => p.id === "pi").default, true);
});

test("registerProvider lowercases the key and keeps the impl", () => {
  const impl = { id: "Mixed", available: true, async create() { return {}; } };
  registerProvider("Mixed", impl);
  assert.equal(getProvider("mixed").id, "mixed");
  assert.throws(() => registerProvider("", {}), /requires both/);
  assert.throws(() => registerProvider("x", null), /requires both/);
});
