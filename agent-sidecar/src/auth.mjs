/**
 * Grok Build subscription auth via @cursor/sdk — browser OAuth that mints a user SDK key.
 * Does not require buying separate API access; needs a paid Grok Build / Cursor plan.
 */

import { Cursor, FileCredentialStore, getDefaultSdkAuthPath } from "@cursor/sdk";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const STATE =
  process.env.PA_AGENT_STATE ||
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "pa");
const AUTH_PATH = process.env.PA_CURSOR_SDK_AUTH || join(STATE, "cursor-sdk-auth.json");

mkdirSync(dirname(AUTH_PATH), { recursive: true, mode: 0o700 });

export function authStore() {
  return new FileCredentialStore(AUTH_PATH);
}

export function authPath() {
  return AUTH_PATH;
}

export function defaultSdkAuthPath() {
  return getDefaultSdkAuthPath();
}

/** Active login flow (at most one). */
let loginAbort = null;
let loginUrl = null;
let loginPromise = null;

export async function authStatus() {
  const status = await Cursor.auth.status({ store: authStore() });
  return {
    ...status,
    authPath: AUTH_PATH,
    loginUrl,
    loggingIn: Boolean(loginPromise),
  };
}

export async function startLogin() {
  if (loginPromise) {
    return { ok: true, loggingIn: true, loginUrl };
  }
  const controller = new AbortController();
  loginAbort = controller;
  loginUrl = null;
  loginPromise = Cursor.auth
    .login({
      openBrowser: false,
      store: authStore(),
      signal: controller.signal,
      apiKeyName: "PA",
      onLoginUrl: (url) => {
        loginUrl = url;
      },
    })
    .then((result) => {
      loginUrl = null;
      loginPromise = null;
      loginAbort = null;
      return {
        ok: true,
        email: result.email || null,
        apiKeyExpiresAtMs: result.apiKeyExpiresAtMs,
      };
    })
    .catch((error) => {
      loginUrl = null;
      loginPromise = null;
      loginAbort = null;
      const message = error?.message || String(error);
      if (/plan_required/i.test(message)) {
        throw new Error(
          "Grok Build needs a paid plan for PA. Sign in with a Pro (or higher) account — no separate API purchase needed.",
        );
      }
      throw error;
    });

  // Give onLoginUrl a moment to fire before returning.
  await Promise.race([
    new Promise((resolve) => setTimeout(resolve, 800)),
    loginPromise.then(() => null).catch(() => null),
  ]);

  return { ok: true, loggingIn: true, loginUrl };
}

export async function waitLogin() {
  if (!loginPromise) {
    const status = await authStatus();
    return { ok: true, status };
  }
  const result = await loginPromise;
  return { ok: true, ...result, status: await authStatus() };
}

export async function cancelLogin() {
  if (loginAbort) loginAbort.abort();
  loginAbort = null;
  loginUrl = null;
  loginPromise = null;
  return { ok: true };
}

export async function logout() {
  await cancelLogin();
  await Cursor.auth.logout({ store: authStore() });
  return { ok: true };
}
