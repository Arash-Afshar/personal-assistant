/**
 * Connectivity helpers + service worker registration for offline shell.
 */

export function isOnline(globals = globalThis) {
  return globals.navigator?.onLine !== false;
}

export function onConnectivityChange(handler, globals = globalThis) {
  const onOnline = () => handler(true);
  const onOffline = () => handler(false);
  globals.addEventListener?.("online", onOnline);
  globals.addEventListener?.("offline", onOffline);
  return () => {
    globals.removeEventListener?.("online", onOnline);
    globals.removeEventListener?.("offline", onOffline);
  };
}

export async function registerServiceWorker(globals = globalThis) {
  const sw = globals.navigator?.serviceWorker;
  if (!sw || !globals.isSecureContext) return null;
  try {
    return await sw.register("/sw.js", { scope: "/" });
  } catch (error) {
    console.warn("PA service worker registration failed", error);
    return null;
  }
}

/** Retry `fn` up to `attempts` times, waiting `delayMs(attempt)` between
 * tries. Resolves with the first success; rethrows the last error. Used
 * for bridge health checks on resume: iOS fires `online` / visibility
 * before the tailnet link is actually usable, so a single failed probe
 * must not be treated as "host is down". */
export async function retryUntil(fn, { attempts = 3, delayMs = (attempt) => 600 * 2 ** attempt, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) await sleep(delayMs(attempt));
    }
  }
  throw lastError;
}

/** Drop shell caches + unregister SW (used by Hard refresh). */
export async function clearOfflineShell(globals = globalThis) {
  try {
    if (globals.caches?.keys) {
      const keys = await globals.caches.keys();
      await Promise.all(keys.map((key) => globals.caches.delete(key)));
    }
  } catch {
    // best-effort
  }
  try {
    const sw = globals.navigator?.serviceWorker;
    if (!sw?.getRegistrations) return;
    const regs = await sw.getRegistrations();
    await Promise.all(regs.map((reg) => reg.unregister()));
  } catch {
    // best-effort
  }
}

export function offlineBannerHtml(offline, bridgeUnreachable, extras = {}) {
  const sidecarDown = Boolean(extras.sidecarDown);
  const unauthorized = Boolean(extras.unauthorized);
  const sync = String(extras.sync || "");
  if (unauthorized) {
    return `<div class="offline-banner" role="status">Session expired. Pair this device again.</div>`;
  }
  if (offline) {
    return `<div class="offline-banner" role="status">You're offline. Showing the cached shell — live chat needs the bridge.</div>`;
  }
  if (bridgeUnreachable) {
    return `<div class="offline-banner" role="status">Bridge unreachable. Cached UI only until the host comes back.</div>`;
  }
  if (sidecarDown) {
    return `<div class="offline-banner warn" role="status">Agent sidecar is down. Chats can't run until it comes back.</div>`;
  }
  if (sync === "connecting" || sync === "synchronizing") {
    const text = sync === "synchronizing" ? "Catching up…" : "Reconnecting…";
    return `<div class="offline-banner sync" role="status">${text}</div>`;
  }
  return "";
}
