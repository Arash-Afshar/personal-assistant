/**
 * Codex provider — via the `codex app-server` JSON-RPC protocol over
 * stdio, following the pattern used by t3code (pingdotgg/t3code,
 * `packages/effect-codex-app-server` + `CodexAdapter.ts`).
 *
 * Do NOT replace this with a hand-rolled `codex exec --json` subprocess:
 * `exec` is the one-shot CLI surface, not the harness channel. The
 * supported way for a third-party harness to drive Codex is the
 * app-server: `initialize` + `initialized`, `thread/start` /
 * `thread/resume`, then `turn/start` per PA turn. See
 * `agent-sidecar/README.md`.
 *
 * Permissions mirror t3code's `auto` runtime mode: `approvalPolicy:
 * "on-request"` with `approvalsReviewer: "auto_review"` (Codex's own
 * auto-reviewer, not a human prompt — PA has no approval UI) and
 * `sandboxPolicy: { type: "workspaceWrite" }`, so writes stay inside
 * the PA-validated cwd. On `thread/resume` we load with `sandbox:
 * "read-only"` (t3code's load-permissions rule: a resumed load must
 * never grant more than the turn that follows) and set the real
 * sandbox on `turn/start`.
 */
import { execFileSync } from "node:child_process";
import { createCodexAppServerClient } from "./codex-app-server.mjs";

export const id = "codex";
export const label = "Codex";
export const kind = "app-server";
export const auth = "subscription";

const VERSION_TIMEOUT_MS = 4_000;

/** Cheap synchronous availability probe, used once at module load. */
export function probeCli(bin) {
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore", timeout: VERSION_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

export const available = probeCli(process.env.PA_CODEX_BIN || "codex");

function resolveCodexBin() {
  return process.env.PA_CODEX_BIN || "codex";
}

/** Only `codex:`-prefixed model ids are forwarded; others use the CLI default. */
export function codexModelArg(model) {
  const value = String(model ?? "").trim();
  if (!value.startsWith(`${id}:`)) return undefined;
  return value.slice(id.length + 1).trim() || undefined;
}

function toolTitle(item) {
  switch (item?.type) {
    case "command_execution":
      return item.command ? `exec ${String(item.command).slice(0, 80)}` : "exec";
    case "file_change":
      return "file_change";
    case "mcp_tool_call":
      return item.tool ? `${item.server || "mcp"}:${item.tool}` : "mcp_tool_call";
    default:
      return item?.type || "tool";
  }
}

/**
 * Map one app-server notification into the sidecar's intermediate
 * vocabulary. Returns null for notifications PA does not surface.
 * `state.deltaItemIds` tracks items whose text already streamed via
 * `item/agentMessage/delta`, so the completed item is not duplicated.
 */
export function mapCodexNotification(method, params, state = {}) {
  if (!method || !params || typeof params !== "object") return null;
  switch (method) {
    case "item/agentMessage/delta": {
      if (params.itemId) state.deltaItemIds ??= new Set();
      if (params.itemId) state.deltaItemIds.add(params.itemId);
      return typeof params.delta === "string" && params.delta
        ? { type: "text-delta", text: params.delta }
        : null;
    }
    case "item/started": {
      const item = params.item || {};
      if (item.type === "agent_message" || item.type === "reasoning") return null;
      return {
        type: "tool-started",
        id: item.id || "",
        title: toolTitle(item),
        detail: "",
        toolType: item.type || "tool",
        args: item.command ? { command: item.command } : null,
      };
    }
    case "item/completed": {
      const item = params.item || {};
      if (item.type === "agent_message") {
        // Fallback only: if no deltas streamed for this item, use its text.
        if (item.id && state.deltaItemIds?.has(item.id)) return null;
        return typeof item.text === "string" && item.text
          ? { type: "text-delta", text: item.text }
          : null;
      }
      if (item.type === "reasoning") return null;
      if (item.type) {
        return {
          type: "tool-completed",
          id: item.id || "",
          title: toolTitle(item),
          detail: item.status || "",
          toolType: item.type,
          args: item.command ? { command: item.command } : null,
          result: typeof item.output === "string" ? item.output : "",
        };
      }
      return null;
    }
    case "turn/completed": {
      const turn = params.turn || {};
      if (turn.status === "completed") return { type: "done", result: null };
      return { type: "error", error: turn.error?.message || `Codex turn ${turn.status || "failed"}.` };
    }
    default:
      return null;
  }
}

/**
 * Answer server→client requests. Approval requests accept (the
 * auto_review reviewer normally decides first; this is the fallback so
 * a prompt never hangs headless). User-input prompts get empty answers
 * (PA has no interactive UI). Anything else gets a JSON-RPC error
 * reply from the client, which Codex treats as a denial.
 */
export async function handleCodexServerRequest(method, _params) {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: "accept" };
    case "item/tool/requestUserInput":
      return { answers: {} };
    default:
      throw new Error(`PA does not handle Codex server request '${method}'`);
  }
}

function turnPermissions() {
  return {
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    sandboxPolicy: { type: "workspaceWrite" },
  };
}

async function ensureThread(handle) {
  const client = handle.client;
  const model = codexModelArg(handle.model);
  if (handle.agentId) {
    // Load read-only (see header); turn/start sets the real sandbox.
    await client.request("thread/resume", {
      threadId: handle.agentId,
      excludeTurns: true,
      cwd: handle.cwd,
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandbox: "read-only",
    });
    return handle.agentId;
  }
  const response = await client.request("thread/start", {
    cwd: handle.cwd,
    threadSource: "user",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
    sandbox: "workspace-write",
    ...(model ? { model } : {}),
  });
  handle.agentId = response?.thread?.id || null;
  return handle.agentId;
}

async function ensureClient(handle) {
  if (handle.client && !handle.client.closed) return handle.client;
  const client = createCodexAppServerClient({
    bin: resolveCodexBin(),
    cwd: handle.cwd,
    onServerRequest: handleCodexServerRequest,
  });
  handle.client = client;
  handle.activeTurnId = null;
  await client.initialize("1.0.0");
  return client;
}

export const codexProvider = {
  id,
  label,
  available,
  kind,
  auth,
  fallback: true,

  async listModels() {
    if (!available) return [];
    return [
      { id: `${id}:default`, provider: id, model: "default", label: "Codex default (configured locally)", available: true },
    ];
  },

  async create({ cwd, model, resumeId } = {}) {
    if (!available) {
      throw new Error("Codex is not installed (no `codex` on PATH; set PA_CODEX_BIN to override).");
    }
    if (!cwd) throw new Error("codex provider requires cwd");
    // The app-server process is spawned lazily on the first turn so a
    // create() never blocks on Codex startup work.
    return { kind, cwd, agentId: resumeId || null, model: model || "auto", client: null, activeTurnId: null };
  },

  async sendTurn(handle, { text, onEvent }) {
    const client = await ensureClient(handle);
    const threadId = await ensureThread(handle);
    if (!threadId) throw new Error("Codex app-server did not return a thread id");
    const model = codexModelArg(handle.model);
    const state = {};
    let terminal = false;
    let queue = Promise.resolve();
    const forward = (mapped) => {
      if (!mapped) return;
      if (mapped.type === "done" || mapped.type === "error") terminal = true;
      queue = queue.then(async () => onEvent(mapped)).catch(() => {});
    };
    const unsubscribe = client.onNotification((method, params) => {
      if (method === "turn/completed" && handle.activeTurnId && params?.turn?.id !== handle.activeTurnId) {
        return; // a stale/foreign turn — not ours
      }
      forward(mapCodexNotification(method, params, state));
    });
    try {
      const response = await client.request("turn/start", {
        threadId,
        input: [{ type: "text", text, text_elements: [] }],
        cwd: handle.cwd,
        // Keep reasoning summaries at Codex's configured value; some
        // providers (e.g. Bedrock) reject `detailed`.
        summary: "auto",
        ...turnPermissions(),
        ...(model ? { model } : {}),
      });
      handle.activeTurnId = response?.turn?.id || null;
      // Wait for the terminal notification (or process death, which
      // fails the pending turn/start request above only if it was
      // still pending; a dead client also surfaces via the listener
      // never firing — so poll liveness while waiting).
      await new Promise((resolve, reject) => {
        if (terminal) return resolve();
        const check = setInterval(() => {
          if (terminal) { clearInterval(check); resolve(); }
          else if (client.closed) {
            clearInterval(check);
            reject(new Error("codex app-server exited during turn"));
          }
        }, 250);
      });
      await queue;
      if (!terminal) await onEvent({ type: "done", result: null });
    } catch (error) {
      if (!terminal) await onEvent({ type: "error", error: error.message });
      throw error;
    } finally {
      unsubscribe();
      handle.activeTurnId = null;
    }
  },

  async cancel(handle) {
    const client = handle?.client;
    if (client && !client.closed && handle.agentId && handle.activeTurnId) {
      try {
        await client.request("turn/interrupt", { threadId: handle.agentId, turnId: handle.activeTurnId });
        return;
      } catch { /* fall through to kill */ }
    }
    client?.close();
  },

  async close(handle) {
    handle?.client?.close();
    handle.client = null;
  },
};

export default codexProvider;
