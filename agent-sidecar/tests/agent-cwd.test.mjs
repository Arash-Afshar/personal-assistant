import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  SENSITIVE_HOME_SEGMENTS,
  sanitizeAgentCwd,
  validateAgentCwd,
} from "../src/agent-cwd.mjs";

const segmentsJson = JSON.parse(
  readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "../../crates/pa-plugin-api/sensitive_home_segments.json",
    ),
    "utf8",
  ),
);

test("SENSITIVE_HOME_SEGMENTS matches pa-plugin-api JSON contract", () => {
  assert.deepEqual(SENSITIVE_HOME_SEGMENTS, segmentsJson);
});

const HOME = process.env.HOME || "/home/test";
const PA_CORE = join(HOME, "repos", "pa-core");
const opts = { home: HOME, paCore: PA_CORE };

test("sanitizeAgentCwd remaps legacy pa tree to pa-core", () => {
  const legacy = join(HOME, "repos", "pa", "web");
  assert.equal(sanitizeAgentCwd(legacy, opts), PA_CORE);
});

test("validateAgentCwd rejects relative paths", () => {
  const r = validateAgentCwd("repos/foo", opts);
  assert.equal(r.ok, false);
  assert.match(r.error, /absolute/);
});

test("validateAgentCwd rejects sensitive .ssh", () => {
  const r = validateAgentCwd(join(HOME, ".ssh"), opts);
  assert.equal(r.ok, false);
  assert.match(r.error, /sensitive/);
});

test("validateAgentCwd accepts workspace under home", () => {
  const r = validateAgentCwd(join(HOME, "repos", "my-app"), opts);
  assert.equal(r.ok, true);
  assert.equal(r.cwd, join(HOME, "repos", "my-app"));
});