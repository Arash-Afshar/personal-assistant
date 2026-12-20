/**
 * PA agent sidecar — localhost Node process for pluggable agent providers.
 *
 * Default provider is Pi (RPC); Cursor / Grok Build (`@cursor/sdk`) is optional
 * fallback. The Rust core owns product state; this sidecar owns live agent
 * handles and streams turn events as NDJSON.
 *
 * Protocol: HTTP JSON + NDJSON turn streams on 127.0.0.1 only.
 */

import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  existsSync,
  statSync,
} from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import {
  authPath,
  authStatus,
  cancelLogin,
  logout,
  startLogin,
  waitLogin,
} from "./auth.mjs";
import { validateAgentCwd } from "./agent-cwd.mjs";
import {
  cancelSession,
  createSession,
  getAgentMeta,
  listBusySessionIds,
  listBusyTurns,
  listModels,
  listProviders,
  releaseSession,
  runSessionTurn,
} from "./providers/index.mjs";

const HOST = process.env.PA_AGENT_HOST || "127.0.0.1";
const PORT = Number(process.env.PA_AGENT_PORT || "8791");
const HEARTBEAT_MS = Number(process.env.PA_AGENT_HEARTBEAT_MS || "15000");
const HOME = process.env.HOME || "";
const STATE =
  process.env.PA_AGENT_STATE
  || join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "pa");
const PA_CORE_CWD =
  process.env.PA_REPO_ROOT
  || process.env.PA_CORE_CWD
  || (HOME ? `${HOME}/repos/pa-core` : "");

function loadOrCreateSidecarToken() {
  const fromEnv = String(process.env.PA_SIDECAR_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  const path = join(STATE, "sidecar.token");
  try {
    if (existsSync(path)) {
      const existing = readFileSync(path, "utf8").trim();
      if (existing) {
        try {
          const mode = statSync(path).mode & 0o777;
          if (mode & 0o077) chmodSync(path, 0o600);
        } catch {
          // best-effort on non-unix
        }
        return existing;
      }
    }
  } catch {
    // fall through and mint
  }
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const token = Buffer.from(
    Array.from({ length: 32 }, () => Math.floor(Math.random() * 256)),
  ).toString("hex");
  writeFileSync(path, token, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // best-effort on non-unix
  }
  return token;
}

const SIDECAR_TOKEN = loadOrCreateSidecarToken();

function isLoopbackHost(host) {
  const h = String(host || "").toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "localhost";
}

if (!isLoopbackHost(HOST) && process.env.PA_AGENT_ALLOW_REMOTE !== "1") {
  console.error(
    `pa-agent-sidecar: refusing to bind ${HOST} (set PA_AGENT_ALLOW_REMOTE=1 to override)`,
  );
  process.exit(1);
}

function authorize(req) {
  const auth = String(req.headers.authorization || "");
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return Boolean(SIDECAR_TOKEN) && bearer === SIDECAR_TOKEN;
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 2_000_000) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function writeNdjson(res, event) {
  res.write(`${JSON.stringify(event)}\n`);
}

function startHeartbeat(res, turnId) {
  if (!HEARTBEAT_MS || HEARTBEAT_MS < 1000) return () => {};
  const timer = setInterval(() => {
    if (res.writableEnded) return;
    try {
      writeNdjson(res, { type: "ping", turnId, ts: Date.now() });
    } catch {
      // ignore write errors during teardown
    }
  }, HEARTBEAT_MS);
  if (typeof timer.unref === "function") timer.unref();
  return () => clearInterval(timer);
}

async function handle(req, res) {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const path = url.pathname;

  if (req.method === "GET" && path === "/health") {
    sendJson(res, 200, { ok: true, service: "pa-agent-sidecar" });
    return;
  }

  // All /v1/* routes require the shared sidecar token (pa-server → sidecar).
  if (!authorize(req)) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }

  if (req.method === "GET" && path === "/v1/providers") {
    sendJson(res, 200, { providers: listProviders() });
    return;
  }

  if (req.method === "GET" && path === "/v1/models") {
    sendJson(res, 200, { models: await listModels() });
    return;
  }

  if (req.method === "GET" && path === "/v1/auth/cursor") {
    sendJson(res, 200, await authStatus());
    return;
  }

  if (req.method === "POST" && path === "/v1/auth/cursor/login") {
    try {
      sendJson(res, 200, await startLogin());
    } catch (error) {
      sendJson(res, 400, { error: error.message || String(error) });
    }
    return;
  }

  if (req.method === "POST" && path === "/v1/auth/cursor/wait") {
    try {
      sendJson(res, 200, await waitLogin());
    } catch (error) {
      sendJson(res, 400, { error: error.message || String(error) });
    }
    return;
  }

  if (req.method === "POST" && path === "/v1/auth/cursor/cancel") {
    sendJson(res, 200, await cancelLogin());
    return;
  }

  if (req.method === "POST" && path === "/v1/auth/cursor/logout") {
    sendJson(res, 200, await logout());
    return;
  }

  if (req.method === "GET" && path === "/v1/turns/busy") {
    const turns = listBusyTurns();
    sendJson(res, 200, {
      turns,
      sessionIds: turns.map((row) => row.sessionId),
    });
    return;
  }

  // GET /v1/sessions/:id/agent
  if (req.method === "GET" && path.startsWith("/v1/sessions/") && path.endsWith("/agent")) {
    const sessionId = decodeURIComponent(path.slice("/v1/sessions/".length, -"/agent".length));
    sendJson(res, 200, { agent: getAgentMeta(sessionId) });
    return;
  }

  // POST /v1/sessions/:id/cancel
  if (req.method === "POST" && path.startsWith("/v1/sessions/") && path.endsWith("/cancel")) {
    const sessionId = decodeURIComponent(path.slice("/v1/sessions/".length, -"/cancel".length));
    sendJson(res, 200, await cancelSession(sessionId));
    return;
  }

  // POST /v1/sessions/:id/turns — NDJSON stream
  if (req.method === "POST" && path.startsWith("/v1/sessions/") && path.endsWith("/turns")) {
    const sessionId = decodeURIComponent(path.slice("/v1/sessions/".length, -"/turns".length));
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      sendJson(res, 400, { error: error.message || String(error) });
      return;
    }
    const text = String(body.text || "").trim();
    const turnId = String(body.turnId || "").trim() || `turn-${Date.now()}`;
    const memoryPack = body.memoryPack ?? undefined;
    if (!text) {
      sendJson(res, 400, { error: "text is required" });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });

    const stopHeartbeat = startHeartbeat(res, turnId);
    let sawTerminal = false;
    try {
      await runSessionTurn({
        sessionId,
        text,
        turnId,
        memoryPack,
        onEvent: async (event) => {
          if (event?.type === "done" || event?.type === "error") sawTerminal = true;
          writeNdjson(res, event);
        },
      });
    } catch (error) {
      if (!sawTerminal) {
        const message = error?.message || String(error);
        writeNdjson(res, {
          type: "error",
          turnId,
          error: /plan_required/i.test(message)
            ? "Cursor needs a paid plan. Sign in under Settings with your subscription — no separate API purchase."
            : message,
        });
      }
    } finally {
      stopHeartbeat();
    }
    res.end();
    return;
  }

  // DELETE /v1/sessions/:id
  if (req.method === "DELETE" && path.startsWith("/v1/sessions/")) {
    const sessionId = decodeURIComponent(path.slice("/v1/sessions/".length).replace(/\/$/, ""));
    if (!sessionId || sessionId.includes("/")) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    await releaseSession(sessionId);
    sendJson(res, 200, { ok: true });
    return;
  }

  // POST /v1/sessions
  if (req.method === "POST" && path === "/v1/sessions") {
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      sendJson(res, 400, { error: error.message || String(error) });
      return;
    }
    const sessionId = String(body.sessionId || "").trim();
    const cwdResult = validateAgentCwd(body.cwd, { home: HOME, paCore: PA_CORE_CWD });
    const provider = String(body.provider || "pi").trim().toLowerCase() || "pi";
    const model = String(body.model || "auto").trim();
    const resumeId = String(body.resumeId || "").trim() || undefined;
    if (!sessionId) {
      sendJson(res, 400, { error: "sessionId and cwd are required" });
      return;
    }
    if (!cwdResult.ok) {
      sendJson(res, 400, { error: cwdResult.error });
      return;
    }
    const cwd = cwdResult.cwd;
    try {
      const created = await createSession({ sessionId, cwd, provider, model, resumeId });
      sendJson(res, 200, {
        agentId: created.agentId,
        sessionId: created.sessionId,
        provider: created.provider,
        authPath: authPath(),
      });
    } catch (error) {
      sendJson(res, 400, { error: error.message || String(error) });
    }
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error("pa-agent-sidecar", error);
    if (!res.headersSent) sendJson(res, 500, { error: error.message || String(error) });
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`pa-agent-sidecar on http://${HOST}:${PORT} (token auth required for /v1)`);
});
