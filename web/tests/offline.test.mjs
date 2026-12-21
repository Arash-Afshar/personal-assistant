import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { clearOfflineShell, isOnline, onConnectivityChange, retryUntil } from "../js/offline.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("isOnline follows navigator.onLine", () => {
  assert.equal(isOnline({ navigator: { onLine: true } }), true);
  assert.equal(isOnline({ navigator: { onLine: false } }), false);
  assert.equal(isOnline({ navigator: {} }), true);
});

test("onConnectivityChange wires online/offline listeners", () => {
  const listeners = new Map();
  const globals = {
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };
  const seen = [];
  const stop = onConnectivityChange((online) => seen.push(online), globals);
  listeners.get("online")();
  listeners.get("offline")();
  assert.deepEqual(seen, [true, false]);
  stop();
  assert.equal(listeners.size, 0);
});

test("retryUntil returns first success after transient failures", async () => {
  let calls = 0;
  const value = await retryUntil(async () => {
    calls += 1;
    if (calls < 3) throw new Error("not yet");
    return "ok";
  }, { attempts: 3, sleep: async () => {} });
  assert.equal(value, "ok");
  assert.equal(calls, 3);
});

test("retryUntil rethrows last error after exhausting attempts", async () => {
  let calls = 0;
  await assert.rejects(
    retryUntil(async () => { calls += 1; throw new Error("down"); }, { attempts: 2, sleep: async () => {} }),
    /down/,
  );
  assert.equal(calls, 2);
});

test("clearOfflineShell deletes caches and unregisters workers", async () => {
  const deleted = [];
  const unregistered = [];
  await clearOfflineShell({
    caches: {
      keys: async () => ["pa-shell-v1", "other"],
      delete: async (key) => {
        deleted.push(key);
        return true;
      },
    },
    navigator: {
      serviceWorker: {
        getRegistrations: async () => [
          { unregister: async () => { unregistered.push("a"); return true; } },
        ],
      },
    },
  });
  assert.deepEqual(deleted, ["pa-shell-v1", "other"]);
  assert.deepEqual(unregistered, ["a"]);
});

test("service worker uses SHELL_CACHE and SHELL_URLS", () => {
  const sw = readFileSync(join(root, "sw.js"), "utf8");
  assert.match(sw, /const SHELL_CACHE\s*=\s*"pa-shell-v\d+"/);
  assert.match(sw, /const SHELL_URLS\s*=/);
  assert.match(sw, /shell precache failed/);
});

test("service worker never caches /api/*", () => {
  const sw = readFileSync(join(root, "sw.js"), "utf8");
  assert.match(sw, /pathname\.startsWith\("\/api\/"\)/);
  assert.match(sw, /isApiRequest/);
  // Early-return on API fetches (do not respondWith / cache).
  assert.match(sw, /if \(isApiRequest\(url\)\) return;/);
  // putShell must also refuse API URLs.
  assert.match(sw, /if \(isApiRequest\(url\)\) return;/);
});

test("service worker precaches every shell asset on disk", () => {
  const sw = readFileSync(join(root, "sw.js"), "utf8");
  const start = sw.indexOf("const SHELL_URLS");
  const end = sw.indexOf("];", start);
  const block = sw.slice(start, end + 2);
  const urls = new Set([...block.matchAll(/"(\/[^"]*)"/g)].map((m) => m[1]));

  const required = new Set([
    "/",
    "/index.html",
    "/manifest.webmanifest",
  ]);

  for (const name of readdirSync(join(root, "js"))) {
    if (name.endsWith(".mjs")) required.add(`/js/${name}`);
  }
  for (const name of readdirSync(join(root, "css"))) {
    if (name.includes(".")) required.add(`/css/${name}`);
  }
  for (const name of readdirSync(join(root, "icons"))) {
    if (name.includes(".")) required.add(`/icons/${name}`);
  }

  const html = readFileSync(join(root, "index.html"), "utf8");
  for (const match of html.matchAll(/(?:href|src)="(\/[^"]+)"/g)) {
    required.add(match[1]);
  }

  const missing = [...required].filter((url) => !urls.has(url)).sort();
  assert.deepEqual(
    missing,
    [],
    `SHELL_URLS missing assets (offline open will break): ${missing.join(", ")}`,
  );

  for (const url of urls) {
    assert.equal(url.startsWith("/api/"), false, `SHELL_URLS must not include API path: ${url}`);
  }
});
