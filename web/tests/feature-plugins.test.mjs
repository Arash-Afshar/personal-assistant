import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("app mounts feature plugins via generic shell context (no plugin-id switches)", () => {
  const src = readFileSync(join(root, "js/app.mjs"), "utf8");
  assert.match(src, /buildFeatureMountContext/);
  assert.match(src, /shellPluginApi/);
  // No hard-coded plugin-id branches beyond the built-in `memory` / `pa` tiles.
  assert.doesNotMatch(src, /pluginId\s*===\s*"(?!memory"|pa")/);
});

test("feature plugins load from discovered shellModule paths, not core web/js", () => {
  const src = readFileSync(join(root, "js/feature-plugins.mjs"), "utf8");
  assert.match(src, /shellModule/);
  assert.match(src, /createShellContext/);
  // Plugin entry modules are discovered, not hard-coded as literal /plugin/… paths.
  assert.doesNotMatch(src, /\/plugin\/[a-z0-9-]+\/[a-z0-9-]+\.mjs/);
});
