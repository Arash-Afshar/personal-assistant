/**
 * Grok Build local agent via @cursor/sdk — subscription auth, no cloud-agent API.
 *
 * Follows t3code's pattern (pingdotgg/t3code): Grok Build is driven through
 * the official `@cursor/sdk` (`Agent.create` / `Agent.resume`) under the
 * provider id `cursor` — there is no separate `grok` driver. Package/API
 * names stay `@cursor/sdk` / `Cursor` / `CURSOR_API_KEY` (official).
 * Deliberate PA deviations from t3code's permission modes: PA has no
 * mode/approval UI, so the SDK sandbox is disabled (t3code's "Full
 * access" equivalent) and `settingSources: []` keeps the SDK from
 * loading `~/.cursor/mcp.json` / plugins into phone chats.
 * PA is a headless phone/desktop chat surface. IDE-only tools (plan mode,
 * AskQuestion approval UI) leave the user stuck with no way to continue, and can
 * leave a run "active" forever so the next send throws AgentBusyError.
 */

import { Agent, Cursor } from "@cursor/sdk";
import { authStore } from "../auth.mjs";

/** Tools that require desktop IDE UI PA users never see. */
export const PA_DISALLOWED_TOOLS = ["switchMode", "createPlan", "askQuestion"];

export const id = "cursor";
export const label = "Grok Build";
export const available = true;
export const kind = "sdk";
export const auth = "subscription";
export const isDefault = false;

/**
 * Default Cursor model for PA. Composer is the cheap, fast model — PA must
 * not silently spend quota on Grok/Opus/etc. unless the user explicitly picks
 * one. Override per-session by sending a `cursor:<model-id>` model.
 */
export const CURSOR_DEFAULT_MODEL = "composer-2.5";

function toolCallPayload(update) {
  return update?.toolCall || update?.tool || {};
}

function toolName(update) {
  const tc = toolCallPayload(update);
  return (
    tc.type ||
    tc.name ||
    update?.name ||
    update?.tool?.name ||
    update?.toolCall?.name ||
    "tool"
  );
}

function toolTitle(update) {
  const name = toolName(update);
  const args = toolCallPayload(update).args || update?.args || {};
  const path =
    args?.path ||
    args?.file_path ||
    args?.target_file ||
    args?.glob ||
    args?.pattern ||
    args?.namespace ||
    args?.toolName ||
    "";
  if (name === "createPlan" || name === "CreatePlan") return "createPlan";
  if (name === "switchMode" || name === "SwitchMode") {
    const mode = args?.target_mode_id || args?.mode || "";
    return mode ? `switchMode ${mode}` : "switchMode";
  }
  return path ? `${name} ${path}` : String(name);
}

function planTextFromTool(update) {
  const tc = toolCallPayload(update);
  const name = toolName(update);
  if (name !== "createPlan" && name !== "CreatePlan" && tc.type !== "createPlan") {
    return "";
  }
  const plan = tc.args?.plan ?? update?.args?.plan;
  return typeof plan === "string" ? plan.trim() : "";
}

function toolDetail(update) {
  const plan = planTextFromTool(update);
  if (plan) return plan.slice(0, 20000);
  if (typeof update.result === "string") return update.result.slice(0, 4000);
  const tc = toolCallPayload(update);
  if (typeof tc.result === "string") return tc.result.slice(0, 4000);
  return "";
}

/** Full, untruncated tool result for the audit log. */
function toolFullResult(update) {
  if (typeof update?.result === "string") return update.result;
  const tc = toolCallPayload(update);
  if (typeof tc.result === "string") return tc.result;
  return "";
}

/** Map SDK interaction updates → intermediate timeline events. */
export function mapCursorUpdate(update) {
  if (!update || typeof update !== "object") return null;
  const type = update.type || update.case || "";
  switch (type) {
    case "text-delta":
      return { type: "text-delta", text: update.text || update.delta || "" };
    case "thinking-delta":
      return { type: "thinking-delta", text: update.text || update.delta || "" };
    case "thinking-completed":
      return { type: "thinking-completed", text: update.text || "" };
    case "tool-call-started":
    case "partial-tool-call":
      return {
        type: "tool-started",
        id: update.callId || update.toolCallId || update.id || "",
        title: toolTitle(update),
        detail: "",
        toolType: toolName(update),
        // Full argument object for the audit log (pa-server stores it gzipped);
        // title/detail above remain the truncated display summary.
        args: toolCallPayload(update).args || update?.args || null,
      };
    case "tool-call-completed": {
      const plan = planTextFromTool(update);
      return {
        type: "tool-completed",
        id: update.callId || update.toolCallId || update.id || "",
        title: toolTitle(update),
        detail: toolDetail(update),
        toolType: toolName(update),
        args: toolCallPayload(update).args || update?.args || null,
        // Full, untruncated result for the audit log.
        result: toolFullResult(update),
        ...(plan ? { plan } : {}),
      };
    }
    case "shell-output-delta": {
      const data = update.value?.data || update.data || update.text || "";
      return {
        type: "tool-output",
        id: update.toolCallId || update.callId || "",
        text: String(data),
      };
    }
    case "turn-ended":
      return { type: "turn-ended" };
    default:
      return { type: "raw", rawType: type };
  }
}

/**
 * Convert intermediate cursor events → sidecar stream protocol
 * (started / thinking / message / done / error) plus optional tool metadata.
 */
export function toStreamEvent(event, turnId) {
  if (!event || typeof event !== "object") return null;
  const base = { turnId };
  switch (event.type) {
    case "text-delta":
      return { ...base, type: "message", text: event.text || "" };
    case "thinking-delta":
    case "thinking-completed":
      return { ...base, type: "thinking", text: event.text || "" };
    case "tool-started":
      return {
        ...base,
        type: "tool",
        phase: "started",
        id: event.id || "",
        title: event.title || "tool",
        toolType: event.toolType || "",
        ...(event.args != null ? { args: event.args } : {}),
      };
    case "tool-completed":
      return {
        ...base,
        type: "tool",
        phase: "completed",
        id: event.id || "",
        title: event.title || "tool",
        toolType: event.toolType || "",
        detail: event.detail || "",
        ...(event.args != null ? { args: event.args } : {}),
        ...(event.result != null ? { result: event.result } : {}),
        ...(event.isError ? { isError: true } : {}),
        ...(event.plan ? { plan: event.plan } : {}),
      };
    case "tool-output":
      return {
        ...base,
        type: "tool",
        phase: "output",
        id: event.id || "",
        text: event.text || "",
      };
    case "done":
      return { ...base, type: "done", result: event.result ?? null };
    case "error":
      return { ...base, type: "error", error: event.error || "unknown error" };
    case "turn-ended":
    case "raw":
      return null;
    default:
      return null;
  }
}

export async function listCursorModels() {
  try {
    const apiKey = await resolveApiKey().catch(() => undefined);
    const models = await Cursor.models.list(apiKey ? { apiKey } : undefined);
    return (models || []).map((item) => {
      const model = item.model || item;
      const id = model.id || item.id || "auto";
      return {
        id: `cursor:${id}`,
        provider: "cursor",
        model: id,
        label: item.label || item.name || `Grok Build ${id}`,
      };
    });
  } catch {
    return [
      { id: "cursor:auto", provider: "cursor", model: "auto", label: "Grok Build Auto" },
    ];
  }
}

async function resolveApiKey() {
  const creds = await authStore().load();
  if (creds?.apiKey) {
    if (creds.apiKeyExpiresAtMs && Date.now() >= creds.apiKeyExpiresAtMs) {
      throw new Error(
        "Grok Build sign-in expired. Open Settings and sign in again with your paid subscription.",
      );
    }
    return creds.apiKey;
  }
  // SDK accepts process.env.CURSOR_API_KEY (official name); PA prefers browser sign-in.
  const envKey = (process.env.CURSOR_API_KEY || "").trim();
  if (envKey) return envKey;
  throw new Error(
    "Grok Build is not signed in. Sign in from PA shell Settings (sidecar Cursor auth), set CURSOR_API_KEY, or use PA Host if installed.",
  );
}

function cursorAgentOptions({ cwd, model }) {
  const modelId = !model || model === "cursor-agent" || model === "default" ? "auto" : model;
  return {
    model: { id: modelId === "auto" ? CURSOR_DEFAULT_MODEL : modelId },
    mode: "agent",
    // Headless PA: never enter IDE plan/question flows that block the phone chat.
    disallowedTools: [...PA_DISALLOWED_TOOLS],
    local: {
      cwd,
      sandboxOptions: { enabled: false },
      settingSources: [],
      enableAgentRetries: true,
    },
  };
}

/** Normalize stored ids (`uuid` vs `agent-uuid`) for Agent.resume. */
export function normalizeResumeId(resumeId) {
  const id = String(resumeId || "").trim();
  if (!id) return "";
  if (id.startsWith("agent-")) return id;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return `agent-${id}`;
  }
  return id;
}

export function isAgentNotFoundError(error) {
  if (!error) return false;
  if (error.code === "not_found" || error.name === "AgentNotFoundError") return true;
  return /agent .+ not found|not found/i.test(String(error.message || error));
}

/**
 * Resume when possible; if the stored agent was deleted/expired, start fresh
 * so phone chats are not permanently stuck on a dead harness_agent_id.
 */
export async function createCursorAgent({ cwd, model, resumeId, deps = {} }) {
  const resumeFn = deps.resume || Agent.resume.bind(Agent);
  const createFn = deps.create || Agent.create.bind(Agent);
  const apiKey = deps.apiKey || (await resolveApiKey());
  const options = { apiKey, ...cursorAgentOptions({ cwd, model }) };

  const resume = normalizeResumeId(resumeId);
  if (resume) {
    try {
      return await resumeFn(resume, options);
    } catch (firstErr) {
      let err = firstErr;
      // Also try the raw id if we prefixed it (or vice versa).
      const raw = String(resumeId || "").trim();
      if (raw && raw !== resume) {
        try {
          return await resumeFn(raw, options);
        } catch (inner) {
          if (!isAgentNotFoundError(inner) && !isAgentNotFoundError(err)) throw inner;
          err = isAgentNotFoundError(inner) ? inner : err;
        }
      }
      if (!isAgentNotFoundError(err)) throw err;
      console.warn(
        `pa-agent-sidecar: resume ${resume} failed (${err?.message || err}); creating fresh agent`,
      );
    }
  }
  return createFn(options);
}

function isBusyError(error) {
  if (!error) return false;
  if (error.name === "AgentBusyError" || error.code === "agent_busy") return true;
  return /already has active run/i.test(String(error.message || error));
}

function runStatus(run) {
  return run?.status || run?.currentStatus || "";
}

function isActiveRunStatus(status) {
  return status === "running" || status === "queued";
}

/**
 * Page through every local run. The Cursor local store lists oldest-first, so the
 * active run sits on the *last* page — matching t3code's abandoned-run recovery.
 *
 * `deps` is injectable for unit tests (listRuns / cancelRun).
 */
export async function listAllCursorRuns(agentId, cwd, deps = {}) {
  const listRuns = deps.listRuns || Agent.listRuns.bind(Agent);
  const items = [];
  let cursor;
  do {
    const page = await listRuns(agentId, {
      runtime: "local",
      cwd,
      ...(cursor ? { cursor } : {}),
    });
    items.push(...(page?.items || []));
    cursor = page?.nextCursor;
  } while (cursor !== undefined && cursor !== null && cursor !== "");
  return items;
}

/**
 * Cancel non-terminal runs so a follow-up send can proceed.
 * Mirrors t3code: walk every page, then cancel each still-active run.
 */
export async function cancelActiveCursorRuns(agentId, cwd, deps = {}) {
  if (!agentId) return 0;
  const cancelRun = deps.cancelRun || Agent.cancelRun.bind(Agent);
  let cancelled = 0;
  try {
    const runs = await listAllCursorRuns(agentId, cwd, deps);
    for (const run of runs) {
      if (!isActiveRunStatus(runStatus(run))) continue;
      try {
        if (typeof run.cancel === "function") {
          await run.cancel();
        } else {
          await cancelRun(run.id, { runtime: "local", cwd });
        }
        cancelled += 1;
      } catch {
        // Best-effort — a racing finish is fine.
      }
    }
  } catch {
    // Store may be gone after delete; ignore.
  }
  return cancelled;
}

/**
 * Send one turn; invoke onEvent for each mapped timeline event.
 * Returns { agentId, result, runId }.
 *
 * Always forces agent mode. If the SDK reports an active run (usually a prior
 * turn that PA healed while the sidecar kept working), cancel across *all*
 * run pages (t3code) and retry once.
 */
export async function sendCursorTurn(agent, text, { onEvent, cwd, onRun } = {}) {
  const agentId = agent.agentId || agent.id || null;
  const workspace = cwd || agent.cwd || process.cwd();

  const start = async () => {
    const run = await agent.send(text, {
      mode: "agent",
      onDelta: async ({ update }) => {
        const event = mapCursorUpdate(update);
        if (event && onEvent) await onEvent(event);
      },
    });
    return run;
  };

  let run;
  try {
    run = await start();
  } catch (error) {
    if (!isBusyError(error)) throw error;
    const cleared = await cancelActiveCursorRuns(agentId, workspace);
    if (cleared === 0) {
      // Still busy but nothing cancelled — surface the original error.
      throw error;
    }
    run = await start();
  }

  if (onRun) onRun(run);

  try {
    const result = await run.wait();
    // If wait settled but the run object still looks active (seen after
    // plan-mode / interrupted turns), clear it before the next send.
    if (isActiveRunStatus(runStatus(run)) || isActiveRunStatus(result?.status)) {
      await cancelActiveCursorRuns(agentId, workspace);
    }
    // Quota/plan failures resolve wait() with status "error" instead of
    // throwing. Surface them as a throw so the registry can fall back to
    // the fallback provider; otherwise the turn ends "done" with no text
    // and the PA chat shows the empty-body "Done." default.
    if (result && (result.status === "error" || result.state === "error")) {
      throw new Error(
        result.error?.message || result.message || "Cursor run ended in error",
      );
    }
    if (onEvent) await onEvent({ type: "done", result: summarizeResult(result) });
    return {
      agentId: agent.agentId || agent.id || agentId || null,
      result,
      runId: run.id || null,
    };
  } catch (error) {
    // If wait fails but the run is still marked active, clear it for the next turn.
    try {
      if (typeof run?.cancel === "function" && isActiveRunStatus(runStatus(run))) {
        await run.cancel();
      } else {
        await cancelActiveCursorRuns(agentId, workspace);
      }
    } catch {
      // ignore
    }
    throw error;
  }
}

function summarizeResult(result) {
  if (!result || typeof result !== "object") return null;
  return {
    status: result.status || result.state || null,
    error: result.error?.message || result.message || null,
  };
}

export async function closeCursorAgent(agent) {
  if (!agent) return;
  const agentId = agent.agentId || agent.id || null;
  const cwd = agent.cwd || process.cwd();
  try {
    await cancelActiveCursorRuns(agentId, cwd);
  } catch {
    // ignore
  }
  try {
    if (typeof agent[Symbol.asyncDispose] === "function") {
      await agent[Symbol.asyncDispose]();
    } else if (typeof agent.close === "function") {
      await agent.close();
    }
  } catch {
    // ignore
  }
}

/** Provider registry entry for Cursor. */
export const cursorProvider = {
  id,
  label,
  available,
  kind,
  auth,
  default: isDefault,
  listModels: listCursorModels,
  async create({ cwd, model, resumeId }) {
    const agent = await createCursorAgent({ cwd, model, resumeId });
    return {
      kind: "cursor",
      provider: "cursor",
      cwd,
      model: model || "auto",
      agent,
      agentId: agent.agentId || agent.id || resumeId || null,
      activeRun: null,
    };
  },
  async sendTurn(handle, { text, onEvent }) {
    const { agentId, runId } = await sendCursorTurn(handle.agent, text, {
      onEvent,
      cwd: handle.cwd,
      onRun: (run) => {
        handle.activeRun = run;
      },
    });
    handle.activeRun = null;
    if (agentId) handle.agentId = agentId;
    handle.activeRunId = runId || null;
    return { agentId: handle.agentId, runId };
  },
  async cancel(handle) {
    const run = handle.activeRun;
    if (run && typeof run.cancel === "function") {
      try {
        await run.cancel();
      } catch {
        // ignore
      }
    }
    await cancelActiveCursorRuns(handle.agentId, handle.cwd);
  },
  async close(handle) {
    await cancelActiveCursorRuns(handle.agentId, handle.cwd);
    await closeCursorAgent(handle.agent);
  },
};

export default cursorProvider;
