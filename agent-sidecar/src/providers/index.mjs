/**
 * Provider registry — Pi by default; Claude Code via @anthropic-ai/claude-agent-sdk and Codex via the `codex app-server` JSON-RPC protocol (t3code patterns); Grok Build via @cursor/sdk under the `cursor` id (t3code pattern); Cursor is the sticky fallback.
 *
 * A provider impl should export (or register):
 *   { id, label, available, kind?, auth?, default?,
 *     listModels?, create?, sendTurn?, cancel?, close? }
 */

import cursorProvider, { toStreamEvent } from "./cursor.mjs";
import { piProvider } from "./pi.mjs";
import { claudeProvider } from "./claude.mjs";
import { codexProvider } from "./codex.mjs";

/** @type {Map<string, object>} */
const registry = new Map();

/** Live agent handles keyed by PA session id. */
const agents = new Map();

/** In-flight turn promises keyed by PA session id — serializes send() per chat. */
const turnChains = new Map();

export function registerProvider(id, impl) {
  if (!id || !impl) throw new Error("registerProvider(id, impl) requires both");
  const key = String(id).toLowerCase();
  registry.set(key, { ...impl, id: key });
  return registry.get(key);
}

export function getProvider(id) {
  return registry.get(String(id || "pi").toLowerCase()) || null;
}

export function listRegisteredProviders() {
  return [...registry.values()];
}

// Built-ins (pi first — primary provider; cursor is sticky fallback below).
// All four built-ins are real providers. Grok Build is the `cursor`
// provider (as in t3code) — there is no separate `grok` driver.
registerProvider(piProvider.id, piProvider);
registerProvider(cursorProvider.id, cursorProvider);
registerProvider(claudeProvider.id, claudeProvider);
registerProvider(codexProvider.id, codexProvider);

export function listProviders() {
  return listRegisteredProviders().map((p) => ({
    id: p.id,
    provider: p.id,
    label: p.label || p.id,
    kind: p.kind || "unknown",
    available: Boolean(p.available),
    default: Boolean(p.default),
    ...(p.auth ? { auth: p.auth } : {}),
    ...(p.model ? { model: p.model } : p.available ? { model: "auto" } : {}),
  }));
}

export async function listModels() {
  const out = [];
  for (const p of listRegisteredProviders()) {
    if (!p.available) {
      out.push({
        id: `${p.id}:default`,
        provider: p.id,
        model: "default",
        label: p.label || p.id,
        available: false,
      });
      continue;
    }
    if (typeof p.listModels === "function") {
      const models = await p.listModels();
      out.push(...(models || []));
    } else {
      out.push({
        id: `${p.id}:auto`,
        provider: p.id,
        model: "auto",
        label: p.label || p.id,
        available: true,
      });
    }
  }
  return out;
}

function requireAvailable(providerId) {
  const p = getProvider(providerId);
  if (!p) throw new Error(`Unknown provider '${providerId}'`);
  if (!p.available) {
    throw new Error(
      `Provider '${p.id}' is not available yet. It is registered as a stub for future wiring.`,
    );
  }
  if (typeof p.create !== "function") {
    throw new Error(`Provider '${p.id}' has no create() implementation`);
  }
  return p;
}

function sameHandle(existing, { cwd, providerId, model, resumeId }) {
  if (!existing) return false;
  if (existing.cwd !== cwd) return false;
  if (existing.provider !== providerId) return false;
  const have = existing.model || "auto";
  const want = model || "auto";
  if (have !== want) return false;
  if (resumeId && existing.agentId && resumeId !== existing.agentId) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Provider fallback
//
// pi is the primary provider. When pi is down (unavailable, or it reports a
// quota / subscription / plan error) BEFORE producing any output, the turn is
// retried once on a fallback provider (default: cursor) and the PA chat is
// pinned to that provider for the rest of its lifetime in this sidecar
// process.
// ---------------------------------------------------------------------------

/** Env override for the fallback provider id; empty string disables fallback. */
export function fallbackProviderId() {
  return String(process.env.PA_FALLBACK_PROVIDER ?? "cursor").trim().toLowerCase();
}

const FALLBACK_ERROR_PATTERN =
  /(plan_required|paid plan|quota|usage limit|usage_limit|subscription|credits?|billing|payment|insufficient|unauthoriz|forbidden|\b40[123]\b|signed in|sign in|expired|rate.?limit|exhaust)/i;

/** True when a provider failure looks like account/quota state, not a bug. */
export function isProviderFallbackError(error) {
  const message = error?.message ? String(error.message) : String(error ?? "");
  return FALLBACK_ERROR_PATTERN.test(message);
}

function fallbackCandidate(failingProviderId) {
  const fbId = fallbackProviderId();
  if (!fbId || fbId === String(failingProviderId || "").toLowerCase()) return null;
  const fb = getProvider(fbId);
  if (!fb || !fb.available || typeof fb.create !== "function") return null;
  return fb;
}

/** Sticky per-session degradation: sid -> { provider, reason, at }. */
const sessionFallbacks = new Map();

export function getSessionFallback(sessionId) {
  return sessionFallbacks.get(String(sessionId || "")) || null;
}

function adoptHandle(sid, created, impl, { cwd, model }) {
  const handle = { ...created };
  handle.sessionId = sid;
  handle.provider = impl.id;
  handle.cwd = cwd;
  handle.model = model || "auto";
  handle.busy = false;
  handle.activeRunId = null;
  handle.activeTurnId = null;
  handle.activeRun = null;
  handle.busySince = null;
  handle._impl = impl;
  agents.set(sid, handle);
  return handle;
}

export async function createSession({ sessionId, cwd, provider, model, resumeId }) {
  const sid = String(sessionId || "").trim();
  if (!sid) throw new Error("sessionId is required");
  if (!cwd) throw new Error("cwd is required");

  const requested = String(provider || "pi").trim().toLowerCase() || "pi";
  // Sticky degradation: once this PA chat has fallen back off its primary
  // provider, keep using the fallback for the rest of its lifetime — but
  // only when the chat is asked for that same (now-degraded) primary.
  const stickyEntry = sessionFallbacks.get(sid);
  const sticky = stickyEntry && stickyEntry.from === requested ? stickyEntry : null;
  const providerId = sticky ? sticky.provider : requested;

  // Resolve the primary provider. If it is not available (e.g. pi not
  // installed), degrade to the fallback provider up front so the session
  // still works — this is the "pi is down → use cursor" path.
  let p;
  try {
    p = requireAvailable(providerId);
  } catch (unavailable) {
    const fb = fallbackCandidate(providerId);
    if (!fb) throw unavailable;
    const primary = getProvider(providerId) || { id: providerId, label: providerId };
    return createWithFallback(sid, cwd, fb, model, resumeId, {
      primary,
      reason: unavailable?.message || String(unavailable),
    });
  }

  const existing = agents.get(sid);
  if (sameHandle(existing, { cwd, providerId, model, resumeId })) {
    return {
      agentId: existing.agentId || null,
      provider: providerId,
      sessionId: sid,
      reused: true,
    };
  }
  if (existing) {
    await releaseSession(sid);
  }

  try {
    const created = await p.create({
      cwd,
      model: model || "auto",
      resumeId: resumeId || undefined,
    });
    const handle = adoptHandle(sid, created, p, { cwd, model: model || "auto" });
    return {
      agentId: handle.agentId || null,
      provider: providerId,
      sessionId: sid,
      reused: false,
    };
  } catch (error) {
    const fb = fallbackCandidate(p.id);
    if (!fb || !isProviderFallbackError(error)) throw error;
    return createWithFallback(sid, cwd, fb, model, resumeId, {
      primary: p,
      reason: error?.message || String(error),
    });
  }
}

/** Create the session on the fallback provider and pin the chat to it. */
async function createWithFallback(sid, cwd, fb, model, resumeId, { primary, reason }) {
  const primaryLabel = primary?.label || primary?.id || "primary";
  let created;
  try {
    created = await fb.create({
      cwd,
      model: model || "auto",
      // The stored resume id may belong to the failed provider; the
      // fallback's create() ignores ids it cannot resume (e.g. a pi
      // session that is not a session file), so pass it through and let
      // it keep the fresh session when resume is not possible.
      resumeId: resumeId || undefined,
    });
  } catch (fbError) {
    throw new Error(
      `${primaryLabel} failed (${reason}); fallback '${fb.id}' also failed (${fbError?.message || fbError}).`,
    );
  }
  const handle = adoptHandle(sid, created, fb, { cwd, model: model || "auto" });
  sessionFallbacks.set(sid, {
    provider: fb.id,
    from: primary?.id || "unknown",
    reason,
    at: Date.now(),
  });
  return {
    agentId: handle.agentId || null,
    provider: fb.id,
    sessionId: sid,
    reused: false,
    fellBackFrom: primary?.id || "primary",
    fallbackReason: reason,
  };
}

async function runExclusive(sessionId, work) {
  const prev = turnChains.get(sessionId) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const chain = prev.then(() => gate, () => gate);
  turnChains.set(sessionId, chain);
  await prev.catch(() => {});
  try {
    return await work();
  } finally {
    release();
    if (turnChains.get(sessionId) === chain) {
      turnChains.delete(sessionId);
    }
  }
}

/**
 * Always prepended so phone agents know the download path — but only when asked.
 * Do not dump notes, plans, or routine replies into `.pa-out/`; that floods the UI
 * with download chips on every turn.
 */
export const PA_OUT_HINT =
  "[PA] Phone downloads: ONLY if the user explicitly asks for a downloadable/saveable file, write that file under `.pa-out/` in the project cwd (example: `.pa-out/plan.md`). PA attaches those files as download chips. Do NOT write to `.pa-out/` for normal replies, work notes, plans, or intermediate docs — chat text is enough unless they asked to download something.";

export function composePrompt(text, memoryPack) {
  const pack = typeof memoryPack === "string" ? memoryPack.trim() : "";
  const preamble = [PA_OUT_HINT, pack].filter(Boolean).join("\n\n");
  return `${preamble}\n\n---\n\n${text}`;
}

/**
 * Run a turn and stream protocol events via onEvent.
 * Always ends with done or error (caller should also guard).
 */
export async function runSessionTurn({
  sessionId,
  text,
  turnId,
  memoryPack,
  onEvent,
}) {
  const sid = String(sessionId || "").trim();
  const tid = String(turnId || "").trim() || `turn-${Date.now()}`;

  return runExclusive(sid, async () => {
    const handle = agents.get(sid);
    if (!handle) {
      throw new Error(`Unknown session '${sid}'. Create it with POST /v1/sessions first.`);
    }
    const impl = handle._impl || getProvider(handle.provider);
    if (!impl || typeof impl.sendTurn !== "function") {
      throw new Error(`Provider '${handle.provider}' cannot send turns`);
    }

    handle.busy = true;
    handle.activeTurnId = tid;
    handle.busySince = Date.now();
    let terminal = false;
    let sawContent = false;
    const emit = async (event) => {
      if (!event) return;
      if (event.type === "done" || event.type === "error") terminal = true;
      if (onEvent) await onEvent(event);
    };
    // Cursor/pi emit intermediate types; map to the stream protocol.
    const forward = async (raw) => {
      let mapped;
      if (raw?.type === "done" || raw?.type === "error") {
        mapped = toStreamEvent(raw, tid) || { ...raw, turnId: tid };
      } else {
        mapped = toStreamEvent(raw, tid);
      }
      if (!mapped) return;
      if (mapped.type === "message" || mapped.type === "tool") sawContent = true;
      await emit(mapped);
    };
    const promptText = composePrompt(text, memoryPack);

    try {
      await emit({
        type: "started",
        turnId: tid,
        provider: handle.provider,
        model: handle.model || "auto",
        agentId: handle.agentId || null,
        cwd: handle.cwd,
      });

      await impl.sendTurn(handle, { text: promptText, onEvent: forward });

      if (!terminal) {
        await emit({ type: "done", turnId: tid, result: null });
      }
      return { agentId: handle.agentId || null, turnId: tid };
    } catch (error) {
      const message = error?.message || String(error);
      const fb = fallbackCandidate(handle.provider);
      if (fb && !terminal && !sawContent && isProviderFallbackError(error)) {
        // Quota/auth/plan failure before any output: retry once on the
        // fallback provider so the chat keeps working.
        try {
          await emit({
            type: "thinking",
            turnId: tid,
            text: `${handle.provider} could not run this turn (${message}). Falling back to ${fb.label || fb.id} for this chat.`,
          });
          await releaseSession(sid);
          const created = await fb.create({
            cwd: handle.cwd,
            model: handle.model || "auto",
            resumeId: undefined,
          });
          const next = adoptHandle(sid, created, fb, {
            cwd: handle.cwd,
            model: handle.model || "auto",
          });
          sessionFallbacks.set(sid, {
            provider: fb.id,
            from: handle.provider,
            reason: message,
            at: Date.now(),
          });
          await fb.sendTurn(next, { text: promptText, onEvent: forward });
          if (!terminal) {
            await emit({ type: "done", turnId: tid, result: null });
          }
          return { agentId: next.agentId || null, turnId: tid, fellBack: fb.id };
        } catch (fallbackError) {
          const combined = new Error(
            `${handle.provider} failed (${message}); ${fb.id} fallback also failed (${fallbackError?.message || fallbackError}).`,
          );
          if (!terminal) {
            await emit({ type: "error", turnId: tid, error: combined.message });
          }
          throw combined;
        }
      }
      if (!terminal) {
        await emit({
          type: "error",
          turnId: tid,
          error: /plan_required/i.test(message)
            ? "Cursor needs a paid plan. Sign in under Settings with your subscription — no separate API purchase."
            : message,
        });
      }
      throw error;
    } finally {
      const targets = new Set([handle]);
      const current = agents.get(sid);
      if (current) targets.add(current);
      for (const target of targets) {
        target.busy = false;
        target.activeRun = null;
        target.activeRunId = null;
        target.activeTurnId = null;
        target.busySince = null;
      }
    }
  });
}

export async function cancelSession(sessionId) {
  const handle = agents.get(sessionId);
  if (!handle) return { ok: true, cancelled: false };
  const impl = handle._impl || getProvider(handle.provider);
  if (impl && typeof impl.cancel === "function") {
    await impl.cancel(handle);
  }
  return { ok: true, cancelled: true };
}

export async function releaseSession(sessionId) {
  const handle = agents.get(sessionId);
  if (!handle) return;
  agents.delete(sessionId);
  const impl = handle._impl || getProvider(handle.provider);
  if (impl && typeof impl.close === "function") {
    await impl.close(handle).catch(() => {});
  }
}

export function getAgentMeta(sessionId) {
  const handle = agents.get(sessionId);
  if (!handle) return null;
  return {
    sessionId,
    provider: handle.provider,
    agentId: handle.agentId || null,
    cwd: handle.cwd,
    model: handle.model || null,
    kind: handle.kind || null,
    busy: Boolean(handle.busy) || turnChains.has(sessionId),
    activeRunId: handle.activeRunId || null,
    activeTurnId: handle.activeTurnId || null,
  };
}

function busyRow(sessionId, handle) {
  return {
    sessionId,
    turnId: handle?.activeTurnId || handle?.activeRunId || null,
    agentId: handle?.agentId || null,
    busySince: handle?.busySince || null,
  };
}

/** Session ids with an in-flight turn (for the core heal path). */
export function listBusySessionIds() {
  return listBusyTurns().map((row) => row.sessionId);
}

export function listBusyTurns() {
  const seen = new Set();
  const out = [];
  for (const [sessionId, handle] of agents) {
    if (handle.busy || turnChains.has(sessionId)) {
      seen.add(sessionId);
      out.push(busyRow(sessionId, handle));
    }
  }
  for (const sessionId of turnChains.keys()) {
    if (seen.has(sessionId)) continue;
    out.push(busyRow(sessionId, agents.get(sessionId) || { sessionId }));
  }
  return out;
}

export { toStreamEvent, agents as _agentsForTests };
