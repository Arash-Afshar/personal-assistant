#!/usr/bin/env node
/**
 * CLI for PA Host — Cursor subscription sign-in without the HTTP sidecar.
 *
 * Commands:
 *   status
 *   cancel
 *   login-flow   — print LOGIN_URL line, keep process alive until sign-in finishes,
 *                  then print DONE JSON. (login+wait must stay in one process.)
 */
import {
  authStatus,
  cancelLogin,
  startLogin,
  waitLogin,
} from "../src/auth.mjs";

const cmd = (process.argv[2] || "status").trim().toLowerCase();

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

try {
  if (cmd === "status") {
    out(await authStatus());
    process.exit(0);
  } else if (cmd === "cancel") {
    out(await cancelLogin());
    process.exit(0);
  } else if (cmd === "login-flow") {
    // Cancel any stale in-process flow (usually none in a fresh process).
    try {
      await cancelLogin();
    } catch {
      /* ignore */
    }
    const started = await startLogin();
    const url = started?.loginUrl || null;
    // Line protocol for Host: first line is the browser URL, then we block.
    out({ phase: "url", ok: true, loginUrl: url, loggingIn: true });
    if (!url) {
      out({
        phase: "done",
        ok: false,
        error: "Cursor did not return a login URL — check network and try again",
      });
      process.exit(1);
    }
    const result = await waitLogin();
    out({ phase: "done", ok: true, ...result });
    process.exit(0);
  } else if (cmd === "login" || cmd === "wait") {
    out({
      ok: false,
      error:
        "Use login-flow (single process). Separate login/wait exits kill the SDK session.",
    });
    process.exit(2);
  } else {
    out({ ok: false, error: `unknown command: ${cmd}` });
    process.exit(2);
  }
} catch (error) {
  out({
    ok: false,
    phase: "done",
    error: error?.message || String(error),
  });
  process.exit(1);
}
