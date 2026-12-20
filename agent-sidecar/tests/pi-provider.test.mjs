import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mapPiEvent,
  piModelArg,
  piToolTitle,
  createLineSplitter,
  createPiRpcClient,
  collectPromptImages,
} from "../src/providers/pi.mjs";

// ---------------------------------------------------------------------------
// collectPromptImages
// ---------------------------------------------------------------------------

test("collectPromptImages: base64-encodes .pa-uploads image paths only", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pa-images-"));
  mkdirSync(join(cwd, ".pa-uploads"), { recursive: true });
  writeFileSync(join(cwd, ".pa-uploads", "photo.png"), Buffer.from("fake-png"));
  writeFileSync(join(cwd, ".pa-uploads", "notes.txt"), "hello");
  const images = collectPromptImages(
    "What is this?\n\nAttached files (in the project workspace):\n- .pa-uploads/photo.png\n- .pa-uploads/notes.txt",
    cwd,
  );
  assert.deepEqual(images, [
    { type: "image", data: Buffer.from("fake-png").toString("base64"), mimeType: "image/png" },
  ]);
});

test("collectPromptImages: ignores traversal, duplicates, and missing files", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pa-images-"));
  const images = collectPromptImages(
    "- .pa-uploads/../secret.png\n- .pa-uploads/gone.jpg\n- .pa-uploads/gone.jpg",
    cwd,
  );
  assert.deepEqual(images, []);
});

// ---------------------------------------------------------------------------
// mapPiEvent
// ---------------------------------------------------------------------------

test("mapPiEvent: text and thinking deltas", () => {
  assert.deepEqual(
    mapPiEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "hello" },
    }),
    { type: "text-delta", text: "hello" },
  );
  assert.deepEqual(
    mapPiEvent({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "hmm" },
    }),
    { type: "thinking-delta", text: "hmm" },
  );
  // transient assistant errors are retried by pi — not surfaced
  assert.equal(
    mapPiEvent({
      type: "message_update",
      assistantMessageEvent: { type: "error", error: "transient" },
    }),
    null,
  );
  assert.equal(mapPiEvent({ type: "message_update" }), null);
});

test("mapPiEvent: tool lifecycle", () => {
  assert.deepEqual(
    mapPiEvent({
      type: "tool_execution_start",
      toolCallId: "tc-1",
      toolName: "bash",
      args: { command: "ls -la" },
    }),
    { type: "tool-started", id: "tc-1", title: "bash ls -la", toolType: "bash", args: { command: "ls -la" } },
  );
  assert.deepEqual(
    mapPiEvent({
      type: "tool_execution_update",
      toolCallId: "tc-1",
      toolName: "bash",
      partialResult: { content: [{ type: "text", text: "partial output" }] },
    }),
    { type: "tool-output", id: "tc-1", text: "partial output" },
  );
  assert.deepEqual(
    mapPiEvent({
      type: "tool_execution_end",
      toolCallId: "tc-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "done output" }] },
      isError: false,
    }),
    { type: "tool-completed", id: "tc-1", title: "bash", detail: "done output", result: "done output", toolType: "bash" },
  );
  assert.equal(
    mapPiEvent({
      type: "tool_execution_end",
      toolCallId: "tc-2",
      toolName: "read",
      result: { content: [] },
      isError: true,
    }).isError,
    true,
  );
});

test("mapPiEvent: terminal assistant error becomes a stream error", () => {
  assert.deepEqual(
    mapPiEvent({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "model exploded" },
    }),
    { type: "error", error: "model exploded" },
  );
  // successful assistant messages are not surfaced
  assert.equal(
    mapPiEvent({
      type: "message_end",
      message: { role: "assistant", stopReason: "stop" },
    }),
    null,
  );
  assert.equal(mapPiEvent({ type: "message_end", message: { role: "user", stopReason: "stop" } }), null);
});

test("mapPiEvent: non-streaming records are dropped", () => {
  for (const record of [
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "agent_settled", aborted: false },
    { type: "queue_update", queuedMessages: [] },
    { type: "response", id: "x", success: true },
    null,
    "nonsense",
    42,
  ]) {
    assert.equal(mapPiEvent(record), null, `expected null for ${JSON.stringify(record)}`);
  }
});

test("piToolTitle", () => {
  assert.equal(piToolTitle("bash", { command: "make test" }), "bash make test");
  assert.equal(piToolTitle("read", { path: "/tmp/x" }), "read /tmp/x");
  assert.equal(piToolTitle("read", { file_path: "/tmp/y" }), "read /tmp/y");
  assert.equal(piToolTitle("think", {}), "think");
  assert.equal(piToolTitle(undefined, undefined), "tool");
});

// ---------------------------------------------------------------------------
// piModelArg — only pi:-prefixed ids pass through
// ---------------------------------------------------------------------------

test("piModelArg filters provider-scoped ids", () => {
  assert.equal(piModelArg("cursor:composer-1"), undefined);
  assert.equal(piModelArg("auto"), undefined);
  assert.equal(piModelArg(""), undefined);
  assert.equal(piModelArg(undefined), undefined);
  assert.equal(piModelArg(null), undefined);
  assert.equal(piModelArg("pi:"), undefined);
  assert.equal(piModelArg("pi:claude-sonnet-4-5"), "claude-sonnet-4-5");
  assert.equal(piModelArg("  pi:gpt-5  "), "gpt-5");
});

// ---------------------------------------------------------------------------
// createLineSplitter — LF-only framing
// ---------------------------------------------------------------------------

test("createLineSplitter: splits on LF across chunk boundaries", () => {
  const lines = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  splitter.push(Buffer.from('{"a":1}\n{"b"'));
  assert.deepEqual(lines, ['{"a":1}']);
  splitter.push(Buffer.from(':2}\n'));
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
});

test("createLineSplitter: strips one trailing CR", () => {
  const lines = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  splitter.push(Buffer.from('{"a":1}\r\n{"b":2}\r\n'));
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
});

test("createLineSplitter: does NOT split on Unicode line separators", () => {
  // node:readline would treat U+2028/U+2029 as boundaries and corrupt this
  const lines = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  splitter.push(Buffer.from('{"t":"a\u2028b\u2029c"}\n'));
  assert.deepEqual(lines, ['{"t":"a\u2028b\u2029c"}']);
  assert.equal(JSON.parse(lines[0]).t, "a\u2028b\u2029c");
});

test("createLineSplitter: flush emits a final unterminated line", () => {
  const lines = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  splitter.push(Buffer.from('{"a":1}'));
  splitter.flush();
  assert.deepEqual(lines, ['{"a":1}']);
});

// ---------------------------------------------------------------------------
// RPC client against a fake child process
// ---------------------------------------------------------------------------

function defaultDataFor(cmd) {
  switch (cmd) {
    case "get_state":
      return { sessionFile: "/home/u/.pi/agent/sessions/x/y.json", sessionId: "sess-1" };
    case "switch_session":
      return {};
    case "clear_queue":
      return { messages: [] };
    case "abort":
      return {};
    case "prompt":
      return { disposition: "started" };
    default:
      return {};
  }
}

function makeFakeChild({ autoRespond = true, respondFor = null } = {}) {
  const child = new EventEmitter();
  const writes = [];
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    writes,
    ended: false,
    write(line) {
      writes.push(line);
      if (!autoRespond) return true;
      const rec = JSON.parse(line);
      const data = respondFor ? respondFor(rec) : defaultDataFor(rec.type);
      if (data === undefined) return true; // test will respond manually
      setImmediate(() => {
        child.stdout.emit(
          "data",
          Buffer.from(
            JSON.stringify({ id: rec.id, type: "response", command: rec.type, success: true, data }) + "\n",
          ),
        );
      });
      return true;
    },
    end() {
      this.ended = true;
      setImmediate(() => child.emit("exit", 0, null));
    },
  };
  child.kill = (sig) => {
    child.killSig = sig;
    setImmediate(() => child.emit("exit", null, sig));
  };
  return child;
}

function emitRecord(child, record) {
  child.stdout.emit("data", Buffer.from(`${JSON.stringify(record)}\n`));
}

test("rpc client: command round-trips by id", async () => {
  const child = makeFakeChild();
  const client = createPiRpcClient({ cwd: "/tmp", spawnImpl: () => child });
  const state = await client.command({ type: "get_state" });
  assert.equal(state.sessionFile, "/home/u/.pi/agent/sessions/x/y.json");
  const sent = JSON.parse(child.stdin.writes[0]);
  assert.equal(sent.type, "get_state");
  assert.ok(sent.id);
});

test("rpc client: failed command rejects with command name and detail", async () => {
  const child = makeFakeChild({ autoRespond: false });
  const client = createPiRpcClient({ cwd: "/tmp", spawnImpl: () => child });
  const promise = client.command({ type: "bogus" });
  const rec = JSON.parse(child.stdin.writes[0]);
  child.stdout.emit(
    "data",
    Buffer.from(
      JSON.stringify({ id: rec.id, type: "response", command: "bogus", success: false, error: "no such command" }) + "\n",
    ),
  );
  await assert.rejects(promise, /command 'bogus' failed \(no such command\)/);
});

test("rpc client: prompt resolves on agent_settled", async () => {
  const child = makeFakeChild();
  const client = createPiRpcClient({ cwd: "/tmp", spawnImpl: () => child });
  const p = client.prompt("hello");
  await new Promise((r) => setImmediate(r));
  emitRecord(child, { type: "agent_settled", aborted: false });
  const res = await p;
  assert.equal(res.disposition, "started");
  assert.equal(res.aborted, false);
});

test("rpc client: prompt reports aborted turns", async () => {
  const child = makeFakeChild();
  const client = createPiRpcClient({ cwd: "/tmp", spawnImpl: () => child });
  const p = client.prompt("hello");
  await new Promise((r) => setImmediate(r));
  emitRecord(child, { type: "agent_settled", aborted: true });
  const res = await p;
  assert.equal(res.aborted, true);
});

test("rpc client: handled disposition resolves without settled", async () => {
  const child = makeFakeChild({
    respondFor: (rec) => (rec.type === "prompt" ? { disposition: "handled" } : defaultDataFor(rec.type)),
  });
  const client = createPiRpcClient({ cwd: "/tmp", spawnImpl: () => child });
  const res = await client.prompt("hello");
  assert.equal(res.disposition, "handled");
  assert.equal(res.aborted, false);
});

test("rpc client: prompt rejects when the process exits mid-turn", async () => {
  const child = makeFakeChild({ autoRespond: false });
  const client = createPiRpcClient({ cwd: "/tmp", spawnImpl: () => child });
  const p = client.prompt("hello");
  child.emit("exit", 1, null);
  await assert.rejects(p, /exited with code 1/);
});

test("rpc client: abort sends clear_queue then abort", async () => {
  const child = makeFakeChild();
  const client = createPiRpcClient({ cwd: "/tmp", spawnImpl: () => child });
  await client.abort();
  const types = child.stdin.writes.map((w) => JSON.parse(w).type);
  assert.deepEqual(types, ["clear_queue", "abort"]);
});

test("rpc client: close ends stdin and resolves on exit", async () => {
  const child = makeFakeChild();
  const client = createPiRpcClient({ cwd: "/tmp", spawnImpl: () => child });
  await client.close();
  assert.equal(child.stdin.ended, true);
});

test("rpc client: events are delivered to onEvent listeners", () => {
  const child = makeFakeChild();
  const client = createPiRpcClient({ cwd: "/tmp", spawnImpl: () => child });
  const seen = [];
  const off = client.onEvent((record) => seen.push(record));
  emitRecord(child, { type: "agent_start" });
  emitRecord(child, { type: "agent_settled", aborted: false });
  off();
  emitRecord(child, { type: "turn_start" });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].type, "agent_start");
});

test("rpc client: non-JSON stdout lines are ignored", () => {
  const child = makeFakeChild();
  const client = createPiRpcClient({ cwd: "/tmp", spawnImpl: () => child });
  const seen = [];
  client.onEvent((record) => seen.push(record));
  child.stdout.emit("data", Buffer.from("not json at all\n"));
  emitRecord(child, { type: "agent_start" });
  assert.equal(seen.length, 1);
});