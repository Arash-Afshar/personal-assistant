/**
 * Minimal JSON-RPC client for the Codex `app-server` protocol, following
 * the pattern used by t3code (pingdotgg/t3code,
 * `packages/effect-codex-app-server`).
 *
 * Do NOT replace this with a hand-rolled `codex exec --json` subprocess:
 * `exec` is the one-shot CLI surface, not the harness channel. The
 * supported way for a third-party harness to drive Codex is the
 * app-server: spawn `codex app-server`, speak newline-delimited
 * JSON-RPC over stdio, `initialize` + `initialized`, then
 * `thread/start` / `thread/resume` and `turn/start`. See
 * `agent-sidecar/README.md`.
 *
 * Server→client requests (approvals, user-input prompts) are answered
 * by the caller-supplied handler; notifications are dispatched to
 * `onNotification`. Requests are matched by numeric id; an unanswered
 * server request is never left hanging — unknown methods get a
 * JSON-RPC error reply so Codex can continue.
 */
import { spawn } from "node:child_process";
import { createLineSplitter } from "./pi.mjs";

export const CODEX_APP_SERVER_CLIENT_NAME = "PA";

export function createCodexAppServerClient({
  bin,
  cwd,
  env = process.env,
  onNotification = () => {},
  onServerRequest = async () => { throw new Error("unhandled server request"); },
  spawnImpl = spawn,
}) {
  const child = spawnImpl(bin, ["app-server"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });

  let nextId = 1;
  const pending = new Map(); // id -> { resolve, reject }
  const listeners = new Set();
  let stderrTail = "";
  let closed = false;

  function writeFrame(frame) {
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  function failAll(error) {
    for (const [, entry] of pending) entry.reject(error);
    pending.clear();
  }

  function handleFrame(frame) {
    if (frame.id !== undefined && frame.method) {
      // Server→client request: answer via the handler, never hang.
      Promise.resolve()
        .then(() => onServerRequest(frame.method, frame.params))
        .then((result) => {
          try {
            writeFrame({ id: frame.id, result: result ?? null });
          } catch { /* process gone */ }
        })
        .catch((error) => {
          try {
            writeFrame({
              id: frame.id,
              error: { code: -32601, message: error?.message || "unhandled server request" },
            });
          } catch { /* process gone */ }
        });
      return;
    }
    if (frame.id !== undefined && (frame.result !== undefined || frame.error !== undefined)) {
      const entry = pending.get(frame.id);
      if (!entry) return;
      pending.delete(frame.id);
      if (frame.error) {
        const err = new Error(frame.error.message || `Codex app-server error ${frame.error.code}`);
        err.code = frame.error.code;
        entry.reject(err);
      } else {
        entry.resolve(frame.result);
      }
      return;
    }
    if (frame.method && frame.params !== undefined) {
      for (const listener of listeners) {
        try { listener(frame.method, frame.params); } catch { /* listener must not kill the client */ }
      }
      try { onNotification(frame.method, frame.params); } catch { /* same */ }
    }
  }

  const splitter = createLineSplitter((line) => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    try { handleFrame(frame); } catch { /* one bad frame must not kill the client */ }
  });
  child.stdout.on("data", (chunk) => splitter.push(chunk));
  child.stdout.on("end", () => splitter.flush());
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-20_000);
  });
  child.on("error", (error) => {
    closed = true;
    failAll(error);
  });
  child.on("exit", (code, signal) => {
    closed = true;
    if (pending.size > 0) {
      const detail = stderrTail.trim().split("\n").slice(-3).join(" ").slice(0, 500);
      failAll(new Error(
        `codex app-server exited (${signal ? `signal ${signal}` : `code ${code}`})${detail ? `: ${detail}` : ""}`,
      ));
    }
  });

  return {
    child,
    get closed() { return closed; },
    onNotification(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    request(method, params) {
      return new Promise((resolve, reject) => {
        if (closed) { reject(new Error("codex app-server is not running")); return; }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        try {
          writeFrame({ id, method, ...(params !== undefined ? { params } : {}) });
        } catch (error) {
          pending.delete(id);
          reject(error);
        }
      });
    },
    notify(method, params) {
      writeFrame({ method, ...(params !== undefined ? { params } : {}) });
    },
    async initialize(version) {
      const result = await this.request("initialize", {
        clientInfo: { name: CODEX_APP_SERVER_CLIENT_NAME, title: CODEX_APP_SERVER_CLIENT_NAME, version },
        capabilities: { experimentalApi: true },
      });
      this.notify("initialized");
      return result;
    },
    close() {
      if (closed) return;
      try { child.stdin.end(); } catch { /* already gone */ }
      if (!child.killed) {
        try { child.kill("SIGTERM"); } catch { /* already gone */ }
      }
    },
  };
}
