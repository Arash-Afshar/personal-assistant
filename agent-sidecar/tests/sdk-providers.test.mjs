import test from "node:test";
import assert from "node:assert/strict";
import { mapClaudeEvent, claudeModelArg, paClaudeCanUseTool } from "../src/providers/claude.mjs";
import { mapCodexNotification, codexModelArg, handleCodexServerRequest } from "../src/providers/codex.mjs";

test("claude: stream_event text/thinking deltas map; assistant dupes ignored after partial", () => {
  const state = {};
  assert.deepEqual(
    mapClaudeEvent({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } } }, state),
    { type: "text-delta", text: "hi" },
  );
  assert.equal(
    mapClaudeEvent({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } }, state),
    null,
  );
  assert.deepEqual(
    mapClaudeEvent({ type: "result", is_error: false, result: "done" }),
    { type: "done", result: "done" },
  );
  assert.deepEqual(
    mapClaudeEvent({ type: "result", is_error: true, result: "boom" }),
    { type: "error", error: "boom" },
  );
});

test("claude: without partials, assistant text blocks are used", () => {
  assert.deepEqual(
    mapClaudeEvent({ type: "assistant", message: { content: [{ type: "text", text: "fallback" }] } }, {}),
    { type: "text-delta", text: "fallback" },
  );
});

test("claude: model only forwarded when claude:-prefixed", () => {
  assert.equal(claudeModelArg("claude:sonnet"), "sonnet");
  assert.equal(claudeModelArg("auto"), undefined);
  assert.equal(claudeModelArg(undefined), undefined);
});

test("claude: canUseTool auto-allows tools, denies AskUserQuestion", async () => {
  assert.equal(paClaudeCanUseTool("Bash", {}, { toolUseID: "1" }).behavior, "allow");
  const denied = paClaudeCanUseTool("AskUserQuestion", {}, { toolUseID: "2" });
  assert.equal(denied.behavior, "deny");
  assert.equal(denied.toolUseID, "2");
});

test("codex: agentMessage deltas stream, completed agent_message not duplicated", () => {
  const state = {};
  assert.deepEqual(
    mapCodexNotification("item/agentMessage/delta", { itemId: "1", delta: "hello" }, state),
    { type: "text-delta", text: "hello" },
  );
  assert.equal(
    mapCodexNotification("item/completed", { item: { id: "1", type: "agent_message", text: "hello" } }, state),
    null,
  );
});

test("codex: completed agent_message without deltas falls back to text", () => {
  assert.deepEqual(
    mapCodexNotification("item/completed", { item: { id: "9", type: "agent_message", text: "fallback" } }, {}),
    { type: "text-delta", text: "fallback" },
  );
});

test("codex: item/started and item/completed map to tool events", () => {
  assert.deepEqual(
    mapCodexNotification("item/started", { item: { id: "2", type: "command_execution", command: "ls" } }, {}),
    { type: "tool-started", id: "2", title: "exec ls", detail: "", toolType: "command_execution", args: { command: "ls" } },
  );
  const tool = mapCodexNotification("item/completed", { item: { id: "2", type: "command_execution", command: "ls", status: "completed", output: "ok" } }, {});
  assert.equal(tool.type, "tool-completed");
  assert.equal(tool.toolType, "command_execution");
});

test("codex: turn/completed maps to done or error by status", () => {
  assert.deepEqual(
    mapCodexNotification("turn/completed", { turn: { id: "t", status: "completed" } }, {}),
    { type: "done", result: null },
  );
  assert.deepEqual(
    mapCodexNotification("turn/completed", { turn: { id: "t", status: "failed", error: { message: "boom" } } }, {}),
    { type: "error", error: "boom" },
  );
  assert.equal(mapCodexNotification("thread/started", { thread: { id: "t1" } }, {}), null);
});

test("codex: server requests accept approvals and answer user-input empty", async () => {
  assert.deepEqual(await handleCodexServerRequest("item/commandExecution/requestApproval", {}), { decision: "accept" });
  assert.deepEqual(await handleCodexServerRequest("item/fileChange/requestApproval", {}), { decision: "accept" });
  assert.deepEqual(await handleCodexServerRequest("item/tool/requestUserInput", {}), { answers: {} });
  await assert.rejects(() => handleCodexServerRequest("item/permissions/requestApproval", {}));
});

test("codex: model only forwarded when codex:-prefixed", () => {
  assert.equal(codexModelArg("codex:gpt-5"), "gpt-5");
  assert.equal(codexModelArg("pi:default"), undefined);
});
