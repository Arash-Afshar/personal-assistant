const STORAGE = {
  token: "pa.deviceToken",
  configured: "pa.configured",
  /** Set when session was restored from HttpOnly cookie (no JS-readable token). */
  cookieOnly: "pa.cookieSession",
};

const COOKIE = "pa_token";

function clearJsCookie() {
  // Drop any legacy JS-readable cookie; HttpOnly cookie is set by the server.
  document.cookie = `${COOKIE}=; path=/; max-age=0; SameSite=Lax`;
}

export async function issueHttpOnlyCookie(token) {
  const key = String(token || "").trim();
  if (!key) return false;
  try {
    const res = await fetch("/api/auth/cookie", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      credentials: "same-origin",
    });
    clearJsCookie();
    return res.ok;
  } catch {
    // Offline / server down — Bearer via localStorage still works for fetch.
    return false;
  }
}

async function clearHttpOnlyCookie() {
  try {
    await fetch("/api/auth/cookie", {
      method: "DELETE",
      credentials: "same-origin",
    });
  } catch {
    // ignore
  }
  clearJsCookie();
}

export function getToken() {
  return (localStorage.getItem(STORAGE.token) || "").trim();
}

function hasCookieOnlyFlag() {
  try {
    return localStorage.getItem(STORAGE.cookieOnly) === "1";
  } catch {
    return false;
  }
}

export function isConfigured() {
  const token = getToken();
  if (token) {
    try {
      localStorage.setItem(STORAGE.configured, "1");
      localStorage.removeItem(STORAGE.cookieOnly);
    } catch {
      // ignore
    }
    return true;
  }
  try {
    if (localStorage.getItem(STORAGE.configured) === "1" && hasCookieOnlyFlag()) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/** Persist token in localStorage and set the HttpOnly device cookie (awaited). */
export async function saveAuth(token) {
  const key = String(token || "").trim();
  if (!key) {
    await clearAuth();
    return false;
  }
  try {
    localStorage.setItem(STORAGE.token, key);
    localStorage.setItem(STORAGE.configured, "1");
    localStorage.removeItem(STORAGE.cookieOnly);
  } catch {
    // ignore quota / private mode
  }
  const ok = await issueHttpOnlyCookie(key);
  return ok || !!getToken();
}

export async function clearAuth() {
  try {
    localStorage.removeItem(STORAGE.token);
    localStorage.removeItem(STORAGE.configured);
    localStorage.removeItem(STORAGE.cookieOnly);
  } catch {
    // ignore
  }
  await clearHttpOnlyCookie();
}

/**
 * iOS Camera QR opens in Safari; the Home Screen PWA often has a separate
 * localStorage. The HttpOnly cookie is shared for the same origin — probe it
 * with an auth-gated API and mark the PWA configured without a JS token.
 */
export async function restoreSessionFromCookie() {
  if (getToken()) return true;
  try {
    const res = await fetch("/api/plugins", { credentials: "same-origin" });
    if (res.status === 401 || res.status === 403) return false;
    if (!res.ok) return false;
    try {
      localStorage.setItem(STORAGE.configured, "1");
      localStorage.setItem(STORAGE.cookieOnly, "1");
    } catch {
      // ignore
    }
    return true;
  } catch {
    return false;
  }
}

function isBinaryBody(body) {
  if (body == null || typeof body === "string") return false;
  if (typeof Blob !== "undefined" && body instanceof Blob) return true;
  if (typeof ArrayBuffer !== "undefined" && body instanceof ArrayBuffer) return true;
  if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView?.(body)) return true;
  if (typeof FormData !== "undefined" && body instanceof FormData) return true;
  return false;
}

export async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
  if (options.body != null && !hasContentType && !isBinaryBody(options.body)) {
    headers["Content-Type"] = "application/json";
  }
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(path, { ...options, headers, credentials: "same-origin" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(body.error || `Request failed (${response.status})`);
    err.status = response.status;
    err.body = body;
    throw err;
  }
  return body;
}

export function connectionErrorMessage(error) {
  const msg = String(error?.message || error || "");
  if (/failed to fetch|networkerror|load failed|connection/i.test(msg)) {
    return "Could not connect to the server.";
  }
  return msg || "Request failed";
}

export function isAuthFailure(error) {
  return Number(error?.status) === 401;
}

/** Upgrade / refresh HttpOnly cookie when we still have a JS token.
 * Await this on boot: firing it in the background races the first
 * cookie-authenticated request in the standalone PWA. */
export async function ensureHttpOnlyCookie() {
  const token = getToken();
  if (token) return issueHttpOnlyCookie(token);
  return false;
}
