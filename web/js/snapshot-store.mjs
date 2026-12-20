/**
 * Lightweight JSON snapshots for offline plugin reads.
 * `SNAPSHOT_KEYS` covers core-owned snapshots; feature plugins derive their
 * own key from their plugin id via `pluginSnapshotKey` (or use their own store).
 */

export const SNAPSHOT_KEYS = Object.freeze({
  plugins: "pa.snapshot.plugins",
  projects: "pa.snapshot.projects",
  todos: "pa.snapshot.todos",
});

/** Stable localStorage key for a feature plugin's offline snapshot. */
export function pluginSnapshotKey(pluginId) {
  return `pa.snapshot.${String(pluginId || "").replace(/[^a-zA-Z0-9_-]+/g, "-")}`;
}

function defaultStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export function readSnapshot(key, storage = defaultStorage()) {
  if (!storage?.getItem) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function writeSnapshot(key, value, storage = defaultStorage()) {
  if (!storage?.setItem) return false;
  if (value == null) {
    try {
      storage.removeItem?.(key);
    } catch {
      // ignore
    }
    return false;
  }
  try {
    storage.setItem(
      key,
      JSON.stringify({ ...value, savedAt: value.savedAt || new Date().toISOString() }),
    );
    return true;
  } catch {
    return false;
  }
}

export function clearSnapshot(key, storage = defaultStorage()) {
  if (!storage?.removeItem) return;
  try {
    storage.removeItem(key);
  } catch {
    // ignore
  }
}
