import test from "node:test";
import assert from "node:assert/strict";
import {
  createCursorAgent,
  isAgentNotFoundError,
  mapCursorUpdate,
  normalizeResumeId,
  PA_DISALLOWED_TOOLS,
  toStreamEvent,
} from "../src/providers/cursor.mjs";
import { listProviders, registerProvider, getProvider } from "../src/providers/index.mjs";

test("disallows IDE-only plan/question tools for headless PA", () => {
  assert.deepEqual(PA_DISALLOWED_TOOLS, ["switchMode", "createPlan", "askQuestion"]);
});

test("maps text and thinking deltas", () => {
  assert.deepEqual(mapCursorUpdate({ type: "text-delta", text: "hi" }), {
    type: "text-delta",
    text: "hi",
  });
  assert.deepEqual(mapCursorUpdate({ type: "thinking-delta", text: "hmm" }), {
    type: "thinking-delta",
    text: "hmm",
  });
});

test("maps tool lifecycle using toolCall.type", () => {
  const started = mapCursorUpdate({
    type: "tool-call-started",
    callId: "1",
    toolCall: { type: "read", args: { path: "a.py" } },
  });
  assert.equal(started.type, "tool-started");
  assert.equal(started.id, "1");
  assert.match(started.title, /read/);
  assert.equal(started.toolType, "read");
});

test("surfaces createPlan markdown on completion", () => {
  const plan = "# Health plugin\n\n- Labs dashboard\n- Apple sync";
  const done = mapCursorUpdate({
    type: "tool-call-completed",
    callId: "plan-1",
    toolCall: { type: "createPlan", args: { plan } },
  });
  assert.equal(done.type, "tool-completed");
  assert.equal(done.title, "createPlan");
  assert.equal(done.plan, plan);
  assert.equal(done.detail, plan);
});

test("labels switchMode with target", () => {
  const started = mapCursorUpdate({
    type: "tool-call-started",
    callId: "2",
    toolCall: { type: "switchMode", args: { target_mode_id: "plan" } },
  });
  assert.equal(started.title, "switchMode plan");
});

test("toStreamEvent includes turnId and protocol types", () => {
  assert.deepEqual(toStreamEvent({ type: "text-delta", text: "hi" }, "t1"), {
    type: "message",
    text: "hi",
    turnId: "t1",
  });
  assert.deepEqual(toStreamEvent({ type: "thinking-delta", text: "hmm" }, "t1"), {
    type: "thinking",
    text: "hmm",
    turnId: "t1",
  });
  assert.deepEqual(
    toStreamEvent({ type: "tool-started", id: "t", title: "read", toolType: "read" }, "t1"),
    {
      type: "tool",
      phase: "started",
      id: "t",
      title: "read",
      toolType: "read",
      turnId: "t1",
    },
  );
  assert.equal(toStreamEvent({ type: "done", result: { status: "ok" } }, "t1").type, "done");
});

test("registry lists cursor (Grok Build), pi, claude, codex — no separate grok stub", () => {
  const providers = listProviders();
  const ids = providers.map((p) => p.id).sort();
  assert.deepEqual(ids, ["claude", "codex", "cursor", "pi"]);
  assert.equal(getProvider("cursor").available, true);
  assert.equal(getProvider("grok"), null);
  // claude/codex are real providers: they have create/sendTurn (availability
  // depends on the CLI being on PATH in this environment).
  assert.equal(typeof getProvider("claude").create, "function");
  assert.equal(typeof getProvider("codex").sendTurn, "function");
});

test("registerProvider can add a custom provider", () => {
  registerProvider("demo", { id: "demo", label: "Demo", available: false });
  assert.equal(getProvider("demo").label, "Demo");
});

test("normalizeResumeId prefixes bare UUIDs", () => {
  assert.equal(normalizeResumeId("agent-abc"), "agent-abc");
  assert.equal(
    normalizeResumeId("10498e6b-2f9e-484c-b892-2401d9d1e8c0"),
    "agent-10498e6b-2f9e-484c-b892-2401d9d1e8c0",
  );
  assert.equal(normalizeResumeId(""), "");
});

test("isAgentNotFoundError matches SDK wording", () => {
  assert.equal(
    isAgentNotFoundError(new Error("Agent 10498e6b-2f9e-484c-b892-2401d9d1e8c0 not found")),
    true,
  );
  assert.equal(isAgentNotFoundError(new Error("rate limited")), false);
});

test("createCursorAgent falls back to create when resume is not found", async () => {
  const created = { agentId: "agent-fresh" };
  const agent = await createCursorAgent({
    cwd: "/tmp",
    model: "auto",
    resumeId: "10498e6b-2f9e-484c-b892-2401d9d1e8c0",
    deps: {
      apiKey: "test-key",
      resume: async () => {
        throw new Error("Agent 10498e6b-2f9e-484c-b892-2401d9d1e8c0 not found");
      },
      create: async () => created,
    },
  });
  assert.equal(agent, created);
});
