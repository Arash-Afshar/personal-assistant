import assert from "node:assert/strict";
import test from "node:test";
import { composePrompt, PA_OUT_HINT } from "../src/providers/index.mjs";

test("composePrompt always includes .pa-out download hint (explicit-ask only)", () => {
  const out = composePrompt("hello", null);
  assert.match(out, /\.pa-out\//);
  assert.match(out, /explicitly asks/i);
  assert.match(out, /Do NOT write to `\.pa-out\/`/);
  assert.match(out, /hello/);
  assert.ok(out.startsWith(PA_OUT_HINT));
});

test("composePrompt keeps string memory pack", () => {
  const out = composePrompt("hi", "Profile: likes tea");
  assert.match(out, /Profile: likes tea/);
  assert.match(out, /hi$/);
});
