/* PA core shell service worker — UI loadable offline.
 * API traffic is never cached here; plugins persist their own snapshots. */

const SHELL_CACHE = "pa-shell-v65";
const SHELL_URLS = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/css/app.css",
  "/js/api.mjs",
  "/js/app.mjs",
  "/js/app-badge.mjs",
  "/js/chat-attach.mjs",
  "/js/chat.mjs",
  "/js/dom.mjs",
  "/js/feature-plugins.mjs",
  "/js/file-chip.mjs",
  "/js/plugin.mjs",
  "/js/memory.mjs",
  "/js/nav.mjs",
  "/js/offline.mjs",
  "/js/pairing.mjs",
  "/js/snapshot-store.mjs",
  "/js/timeline.mjs",
  "/js/todo-reminders.mjs",
  "/js/util.mjs",
  "/js/voice.mjs",
  "/js/wake-lock.mjs",
  "/vendor/morphdom.min.js",
  "/icons/favicon-32.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // Fail the whole install if any shell asset is missing. A partial
      // precache + activate would delete the previous good cache and leave
      // the PWA unable to open offline.
      await Promise.all(
        SHELL_URLS.map(async (url) => {
          const response = await fetch(url, { cache: "reload" });
          if (!response.ok) {
            throw new Error(`shell precache failed: ${url} (${response.status})`);
          }
          await cache.put(url, response);
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith("pa-shell-") && key !== SHELL_CACHE)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

function isApiRequest(url) {
  return url.pathname.startsWith("/api/");
}

function isShellRequest(url) {
  if (url.pathname.startsWith("/plugin/")) return false;
  if (url.pathname === "/" || url.pathname === "/index.html") return true;
  if (url.pathname === "/manifest.webmanifest") return true;
  return (
    url.pathname.startsWith("/js/")
    || url.pathname.startsWith("/css/")
    || url.pathname.startsWith("/icons/")
    || url.pathname.startsWith("/vendor/")
  );
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  // Never cache /api/* — let the network handle it (or fail offline).
  if (isApiRequest(url)) return;

  if (isShellRequest(url)) {
    // Online: prefer network so deploys show up immediately after Refresh.
    event.respondWith(networkFirst(request));
    return;
  }

  event.respondWith(networkFirst(request));
});

async function networkFirst(request) {
  try {
    const response = await fetch(request, { cache: "no-store" });
    if (response.ok) {
      void putShell(request, response.clone());
      return response;
    }
    // Never hand a 404/500 to the module loader: a renamed/deleted shell
    // module would blank the app even when a good copy is cached.
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;
    if (request.mode === "navigate") {
      const fallback = await caches.match("/", { ignoreSearch: true });
      if (fallback) return fallback;
    }
    return response;
  } catch (error) {
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;
    const fallback = await caches.match("/", { ignoreSearch: true });
    if (fallback && request.mode === "navigate") return fallback;
    throw error;
  }
}

async function updateCache(request) {
  try {
    const response = await fetch(request, { cache: "no-store" });
    if (response.ok) await putShell(request, response);
  } catch {
    // stay on cached copy
  }
}

async function putShell(request, response) {
  if (!response || !response.ok) return;
  try {
    const url = new URL(request.url);
    if (isApiRequest(url)) return;
    if (url.pathname.startsWith("/plugin/")) return;
    const cache = await caches.open(SHELL_CACHE);
    await cache.put(request, response);
  } catch {
    // quota / opaque
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      for (const client of all) {
        if ("focus" in client) {
          await client.focus();
          try {
            const pluginId = event.notification?.data?.pluginId;
            if (pluginId) {
              client.postMessage({ type: "pa-open-plugin", pluginId: String(pluginId) });
            }
          } catch {
            /* ignore */
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow("/");
      }
    })(),
  );
});
