/**
 * Pi default agent backend.
 *
 * Spawns `pi --mode rpc` as a child process per PA session and speaks the
 * JSONL RPC protocol (see Pi coding agent RPC docs). Process
 * isolation: a pi crash cannot take the sidecar down, and stdout stays
 * pure JSONL (diagnostics go to stderr, relayed to the sidecar log).
 *
 * Session continuity: pi persists chats to disk. `get_state` returns
 * `sessionFile`, which we keep as the agent id so PA can resume a chat
 * across sidecar/core restarts via `switch_session`.
 *
 * Default PA provider. When Pi is unavailable or fails with an
 * account-level error before any output, the registry falls back to
 * `PA_FALLBACK_PROVIDER` (default `cursor`).
 */

import { spawn, execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, normalize, sep } from "node:path";

export const id = "pi";
export const label = "Pi";
export const kind = "rpc";
export const auth = "local";

const PI_BIN_ENV = "PA_PI_BIN";
const VERSION_TIMEOUT_MS = 4_000;
const CLOSE_GRACE_MS = 3_000;
const CLOSE_KILL_MS = 5_000;
const DETAIL_MAX_CHARS = 2_000;

export function resolvePiBin() {
  const fromEnv = String(process.env[PI_BIN_ENV] || "").trim();
  return fromEnv || "pi";
}

/** Cheap synchronous availability probe, used once at module load. */
export function probePi(bin = resolvePiBin()) {
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore", timeout: VERSION_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

/**
 * PA model ids are provider-scoped (`cursor:*`, `auto`, …). Only pass
 * `pi:`-prefixed ids through; everything else leaves pi on its configured
 * default model so a cursor-shaped id never breaks the fallback.
 */
export function piModelArg(model) {
  const value = String(model ?? "").trim();
  if (!value.startsWith("pi:")) return undefined;
  const rest = value.slice(3).trim();
  return rest || undefined;
}

// ---------------------------------------------------------------------------
// JSONL framing
// ---------------------------------------------------------------------------

/**
 * Split a stdout chunk stream into lines on LF only (stripping one optional
 * preceding CR). Deliberately NOT node:readline — readline also treats the
 * Unicode line/paragraph separators (U+2028/U+2029) as boundaries and would
 * corrupt JSONL payloads containing them.
 */
export function createLineSplitter(onLine) {
  let buffer = Buffer.alloc(0);
  return {
    push(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      let index;
      while ((index = buffer.indexOf(0x0a)) !== -1) {
        let line = buffer.subarray(0, index).toString("utf8");
        buffer = buffer.subarray(index + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line.trim()) onLine(line);
      }
    },
    flush() {
      const rest = buffer.toString("utf8").trim();
      buffer = Buffer.alloc(0);
      if (rest) onLine(rest);
    },
  };
}

// ---------------------------------------------------------------------------
// RPC client
// ---------------------------------------------------------------------------

export function createPiRpcClient({
  cwd,
  model,
  spawnImpl = spawn,
  env = process.env,
} = {}) {
  const args = ["--mode", "rpc"];
  if (model) args.push("--model", model);

  const child = spawnImpl(resolvePiBin(), args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });

  /** @type {Map<string, {resolve: Function, reject: Function}>} */
  const pending = new Map();
  const listeners = new Set();
  let seq = 0;
  let exited = false;
  let exitError = null;

  function failAll(error) {
    for (const [, entry] of pending) entry.reject(error);
    pending.clear();
  }

  const splitter = createLineSplitter((line) => {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      return; // stdout is reserved for JSONL; ignore anything else
    }
    if (record && record.type === "response") {
      const entry = record.id != null ? pending.get(record.id) : null;
      if (!entry) return;
      pending.delete(record.id);
      if (record.success === false) {
        const detail = record.error ? ` (${record.error})` : "";
        entry.reject(
          new Error(`pi RPC command '${record.command || "?"}' failed${detail}`),
        );
      } else {
        entry.resolve(record.data);
      }
      return;
    }
    for (const listener of [...listeners]) {
      try {
        listener(record);
      } catch {
        // A listener error must not kill the stream.
      }
    }
  });

  child.stdout.on("data", (chunk) => splitter.push(chunk));
  child.stdout.on("end", () => splitter.flush());
  if (child.stderr) {
    child.stderr.on("data", (chunk) => {
      try {
        process.stderr.write(`[pi] ${chunk}`);
      } catch {
        // stderr relay is best-effort
      }
    });
  }

  child.on("error", (error) => {
    if (exited) return;
    exited = true;
    exitError = error;
    failAll(error);
  });
  child.on("exit", (code, signal) => {
    if (exited) return;
    exited = true;
    exitError =
      signal != null
        ? new Error(`pi exited on signal ${signal}`)
        : new Error(`pi exited with code ${code}`);
    failAll(exitError);
  });

  function command(cmd) {
    return new Promise((resolve, reject) => {
      if (exited) {
        reject(exitError || new Error("pi process is not running"));
        return;
      }
      const commandId = `pa-${++seq}`;
      pending.set(commandId, { resolve, reject });
      try {
        child.stdin.write(`${JSON.stringify({ id: commandId, ...cmd })}\n`);
      } catch (error) {
        pending.delete(commandId);
        reject(error);
      }
    });
  }

  function onEvent(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  /**
   * Send a prompt; resolve when the turn settles.
   * - `handled` disposition: pi handled it inline → resolve immediately.
   * - `started`/`queued`: wait for the `agent_settled` event.
   * Rejects if the command is rejected or the process dies before settling.
   *
   * The settle listener is registered BEFORE the write so a fast turn whose
   * events land in the same stdout chunk cannot be missed.
   */
  function prompt(message, images = []) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let disposition = null;

      const offSettled = onEvent((record) => {
        if (settled || record?.type !== "agent_settled") return;
        settled = true;
        cleanup();
        resolve({
          disposition: disposition || "started",
          aborted: record.aborted === true,
        });
      });
      const onExit = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(exitError || new Error("pi exited before the turn finished"));
      };
      const cleanup = () => {
        offSettled();
        child.removeListener("exit", onExit);
        child.removeListener("error", onExit);
      };
      child.once("exit", onExit);
      child.once("error", onExit);

      command(
        images.length ? { type: "prompt", message, images } : { type: "prompt", message },
      )
        .then((data) => {
          disposition = data?.disposition || null;
          if (disposition === "handled" && !settled) {
            settled = true;
            cleanup();
            resolve({ disposition: "handled", aborted: false });
          }
          // started/queued: the agent_settled listener resolves us.
        })
        .catch((error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        });
    });
  }

  /** Esc semantics: drop queued follow-ups, then abort the active run. */
  async function abort() {
    if (exited) return;
    await command({ type: "clear_queue" }).catch(() => {});
    await command({ type: "abort" }).catch(() => {});
  }

  function close() {
    return new Promise((resolve) => {
      if (exited) return resolve();
      let done = false;
      let termTimer = null;
      let killTimer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (termTimer) clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
        child.removeListener("exit", finish);
        resolve();
      };
      child.on("exit", finish);
      termTimer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }, CLOSE_GRACE_MS);
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, CLOSE_KILL_MS);
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    });
  }

  return {
    child,
    command,
    prompt,
    abort,
    close,
    onEvent,
    get exited() {
      return exited;
    },
    get exitError() {
      return exitError;
    },
  };
}

// ---------------------------------------------------------------------------
// Prompt images
// ---------------------------------------------------------------------------

const IMAGE_MIME_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
};
const MAX_PROMPT_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * Collect image attachments referenced in a PA turn as Pi RPC image blocks.
 * The web client appends uploaded files as `.pa-uploads/<name>` paths in the
 * message text; for image files, read them (resolved under `cwd`, never
 * outside it) and base64-encode them so a vision-capable model sees the
 * picture directly instead of only a path. Non-image files stay path-only,
 * and the text block is left untouched.
 */
export function collectPromptImages(text, cwd) {
  const root = normalize(String(cwd || ""));
  if (!root) return [];
  const seen = new Set();
  const images = [];
  for (const match of String(text || "").matchAll(/\.pa-uploads\/([A-Za-z0-9._\/-]+)/g)) {
    const rel = normalize(match[1]);
    if (rel.startsWith("..") || seen.has(rel)) continue;
    seen.add(rel);
    const mime = IMAGE_MIME_BY_EXT[rel.split(".").pop()?.toLowerCase() || ""];
    if (!mime) continue;
    const file = join(root, ".pa-uploads", rel);
    if (!file.startsWith(root + sep)) continue;
    try {
      if (statSync(file).size > MAX_PROMPT_IMAGE_BYTES) continue;
      images.push({ type: "image", data: readFileSync(file).toString("base64"), mimeType: mime });
    } catch {
      // Missing/unreadable upload: leave the path in the text for the agent.
    }
  }
  return images;
}

// ---------------------------------------------------------------------------
// Event mapping (pure — unit tested)
// ---------------------------------------------------------------------------

function textOfContentBlocks(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function truncate(text, max = DETAIL_MAX_CHARS) {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function piToolTitle(toolName, args) {
  const name = String(toolName || "tool");
  if (!args || typeof args !== "object") return name;
  const hint =
    (typeof args.command === "string" && args.command) ||
    (typeof args.path === "string" && args.path) ||
    (typeof args.file_path === "string" && args.file_path) ||
    "";
  return hint ? `${name} ${truncate(hint, 80)}` : name;
}

function piErrorText(error) {
  if (!error) return "Pi provider returned an error.";
  if (typeof error === "string") return error;
  if (typeof error.message === "string" && error.message) return error.message;
  return truncate(JSON.stringify(error), 400);
}

/**
 * Map one pi RPC session event into the sidecar's intermediate stream
 * vocabulary (text-delta / thinking-delta / tool-* / error). Returns null
 * for events PA does not surface (agent_start, turn_*, message_start,
 * queue updates, …).
 *
 * Transient `assistantMessageEvent` errors are intentionally ignored — pi
 * may retry the attempt. Only the terminal `message_end` with
 * `stopReason: "error"` becomes a stream error.
 */
export function mapPiEvent(record) {
  if (!record || typeof record !== "object") return null;
  switch (record.type) {
    case "message_update": {
      const update = record.assistantMessageEvent;
      if (!update || typeof update !== "object") return null;
      if (update.type === "text_delta") {
        return { type: "text-delta", text: update.delta ?? "" };
      }
      if (update.type === "thinking_delta") {
        return { type: "thinking-delta", text: update.delta ?? "" };
      }
      return null;
    }
    case "tool_execution_start":
      return {
        type: "tool-started",
        id: record.toolCallId || "",
        title: piToolTitle(record.toolName, record.args),
        toolType: record.toolName || "",
        // Full argument object for the audit log.
        args: record.args ?? null,
      };
    case "tool_execution_update":
      return {
        type: "tool-output",
        id: record.toolCallId || "",
        // Full partial output for the audit log (display detail stays capped).
        text: textOfContentBlocks(record.partialResult?.content),
      };
    case "tool_execution_end":
      return {
        type: "tool-completed",
        id: record.toolCallId || "",
        title: piToolTitle(record.toolName),
        detail: truncate(textOfContentBlocks(record.result?.content)),
        // Full, untruncated result for the audit log.
        result: textOfContentBlocks(record.result?.content),
        toolType: record.toolName || "",
        ...(record.isError ? { isError: true } : {}),
      };
    case "message_end": {
      const message = record.message;
      if (message && message.role === "assistant" && message.stopReason === "error") {
        return {
          type: "error",
          error: message.errorMessage || "Pi provider returned an error.",
        };
      }
      return null;
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Provider registration object
// ---------------------------------------------------------------------------

export const available = probePi();

export const piProvider = {
  id,
  label,
  available,
  kind,
  auth,
  fallback: true,
  default: true,
  isDefault: true,

  async listModels() {
    if (!available) return [];
    return [
      {
        id: `${id}:default`,
        provider: id,
        model: "default",
        label: "Pi default (configured in ~/.pi)",
        available: true,
      },
    ];
  },

  async create({ cwd, model, resumeId, sessionId } = {}) {
    if (!available) {
      throw new Error("Pi is not installed (no `pi` on PATH; set PA_PI_BIN to override).");
    }
    if (!cwd) throw new Error("pi provider requires cwd");

    const client = createPiRpcClient({ cwd, model: piModelArg(model) });
    let agentId = null;
    try {
      const state = await client.command({ type: "get_state" });
      agentId = state?.sessionFile || state?.sessionId || null;
      if (resumeId && resumeId !== agentId) {
        try {
          await client.command({ type: "switch_session", sessionPath: resumeId });
          const resumed = await client.command({ type: "get_state" });
          agentId = resumed?.sessionFile || agentId;
        } catch {
          // Resume target missing/unreadable — keep the fresh session.
        }
      }
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }

    return {
      kind,
      client,
      cwd,
      agentId,
      sessionId: sessionId || null,
      label,
    };
  },

  async sendTurn(handle, { text, onEvent }) {
    if (!handle?.client) throw new Error("pi handle has no RPC client");

    // Serialize mapping through a promise chain so async onEvent consumers
    // (the NDJSON writer) see events in stream order.
    let queue = Promise.resolve();
    const off = handle.client.onEvent((record) => {
      queue = queue
        .then(async () => {
          const mapped = mapPiEvent(record);
          if (mapped) await onEvent(mapped);
        })
        .catch(() => {});
    });

    try {
      await handle.client.prompt(text, collectPromptImages(text, handle.cwd));
      await queue; // drain trailing mapped events before resolving
    } finally {
      off();
    }
  },

  async cancel(handle) {
    if (handle?.client) await handle.client.abort();
  },

  async close(handle) {
    if (handle?.client) await handle.client.close();
  },
};

export default piProvider;