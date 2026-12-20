/**
 * Claude Code provider — via the official `@anthropic-ai/claude-agent-sdk`
 * `query()` API, following the pattern used by t3code
 * (pingdotgg/t3code, `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`).
 *
 * Do NOT replace this with a hand-rolled `claude -p --output-format
 * stream-json` subprocess: the SDK drives the Claude Code CLI through the
 * supported channel (custom process spawning, `canUseTool`, resume via
 * `options.resume`), and that is the usage Anthropic's ToS / account
 * tooling expects from third-party harnesses. The one-shot CLI flags
 * (`--permission-mode bypassPermissions` etc.) are exactly the shape that
 * gets accounts flagged; see `agent-sidecar/README.md`.
 *
 * Per turn we open one `query()` with a single-message async-iterable
 * prompt (the SDK's streaming-input form), `includePartialMessages`, the
 * `claude_code` system-prompt preset, and `canUseTool` installed in every
 * mode — as t3code does. PA has no approval UI, so `canUseTool`
 * auto-allows tool calls inside the PA-validated cwd and denies only
 * `AskUserQuestion` (the user answers in a later turn). `permissionMode`
 * stays `"default"`; we never set `bypassPermissions` or
 * `allowDangerouslySkipPermissions`.
 *
 * Session continuity: the `session_id` from the `init` system message is
 * kept as `handle.agentId` and passed back as `options.resume` on the
 * next turn.
 */
import { execFileSync } from "node:child_process";

export const id = "claude";
export const label = "Claude Code";
export const kind = "claude-agent-sdk";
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

export const available = probeCli(process.env.PA_CLAUDE_BIN || "claude");

function resolveClaudeBin() {
  return process.env.PA_CLAUDE_BIN || "claude";
}

/** Only `claude:`-prefixed model ids are forwarded; others use the CLI default. */
export function claudeModelArg(model) {
  const value = String(model ?? "").trim();
  if (!value.startsWith(`${id}:`)) return undefined;
  return value.slice(id.length + 1).trim() || undefined;
}

/** Lazily import the SDK so a missing package degrades this provider only. */
let sdkPromise = null;
export function loadClaudeSdk() {
  sdkPromise ??= import("@anthropic-ai/claude-agent-sdk");
  return sdkPromise;
}

function textOfBlocks(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

/**
 * Map one SDK message into the sidecar's intermediate vocabulary. With
 * `includePartialMessages`, `stream_event` deltas are authoritative and
 * complete `assistant` messages are duplicates (ignored once any partial
 * event has been seen). Returns null for messages PA does not surface.
 */
export function mapClaudeEvent(record, state = {}) {
  if (!record || typeof record !== "object") return null;
  switch (record.type) {
    case "stream_event": {
      state.sawPartial = true;
      const ev = record.event || {};
      if (ev.type === "content_block_delta" && ev.delta) {
        if (ev.delta.type === "text_delta") return { type: "text-delta", text: ev.delta.text || "" };
        if (ev.delta.type === "thinking_delta") return { type: "thinking-delta", text: ev.delta.thinking || "" };
      }
      if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
        return {
          type: "tool-started",
          id: ev.content_block.id || "",
          title: ev.content_block.name || "tool",
          detail: "",
          toolType: ev.content_block.name || "tool",
          args: ev.content_block.input || null,
        };
      }
      return null;
    }
    case "assistant": {
      if (state.sawPartial) return null;
      const text = textOfBlocks(record.message?.content);
      return text ? { type: "text-delta", text } : null;
    }
    case "result": {
      if (record.is_error) {
        return { type: "error", error: record.result || "Claude Code returned an error." };
      }
      return { type: "done", result: record.result ?? null };
    }
    default:
      return null;
  }
}

/**
 * `canUseTool` as t3code installs it: present in every permission mode so
 * ask-rules and interactive prompts can be honoured. PA has no approval
 * UI, so tool calls are auto-allowed (the cwd is PA-validated and the
 * user opted into this provider); only `AskUserQuestion` is denied —
 * the user answers in a later turn instead.
 */
export function paClaudeCanUseTool(toolName, _input, options) {
  if (toolName === "AskUserQuestion") {
    return {
      behavior: "deny",
      message: "PA has no interactive prompt UI. Answer in your next message instead.",
      toolUseID: options?.toolUseID,
    };
  }
  return { behavior: "allow", toolUseID: options?.toolUseID };
}

async function* singleMessagePrompt(text) {
  yield {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
  };
}

export const claudeProvider = {
  id,
  label,
  available,
  kind,
  auth,
  fallback: true,

  async listModels() {
    if (!available) return [];
    return [
      { id: `${id}:default`, provider: id, model: "default", label: "Claude Code default (configured locally)", available: true },
    ];
  },

  async create({ cwd, model, resumeId } = {}) {
    if (!available) {
      throw new Error("Claude Code is not installed (no `claude` on PATH; set PA_CLAUDE_BIN to override).");
    }
    if (!cwd) throw new Error("claude provider requires cwd");
    return { kind, cwd, agentId: resumeId || null, model: model || "auto", abortController: null };
  },

  async sendTurn(handle, { text, onEvent }) {
    const sdk = await loadClaudeSdk();
    const abortController = new AbortController();
    handle.abortController = abortController;
    const bin = resolveClaudeBin();
    const model = claudeModelArg(handle.model);
    const options = {
      cwd: handle.cwd,
      permissionMode: "default",
      includePartialMessages: true,
      canUseTool: paClaudeCanUseTool,
      systemPrompt: { type: "preset", preset: "claude_code" },
      abortController,
      env: process.env,
      ...(model ? { model } : {}),
      ...(handle.agentId ? { resume: handle.agentId } : {}),
      // Only pin the executable when the user overrode the PATH lookup;
      // otherwise let the SDK resolve `claude` itself.
      ...(bin !== "claude" ? { pathToClaudeCodeExecutable: bin } : {}),
    };
    const state = {};
    let terminal = false;
    let queue = Promise.resolve();
    const forward = (record) => {
      if (record?.type === "system" && record.subtype === "init" && record.session_id) {
        handle.agentId = record.session_id;
      }
      if (record?.type === "result" && record.session_id) handle.agentId = record.session_id;
      const mapped = mapClaudeEvent(record, state);
      if (!mapped) return;
      if (mapped.type === "done" || mapped.type === "error") terminal = true;
      queue = queue.then(async () => onEvent(mapped)).catch(() => {});
    };
    try {
      const queryRuntime = sdk.query({ prompt: singleMessagePrompt(text), options });
      for await (const record of queryRuntime) forward(record);
      await queue;
      if (!terminal) await onEvent({ type: "done", result: null });
    } catch (error) {
      if (!terminal) await onEvent({ type: "error", error: error.message });
      throw error;
    } finally {
      handle.abortController = null;
    }
  },

  async cancel(handle) {
    handle?.abortController?.abort();
  },

  async close() {
    // One SDK query per turn; nothing persistent to dispose.
  },
};

export default claudeProvider;
