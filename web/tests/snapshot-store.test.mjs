import assert from "node:assert/strict";
import test from "node:test";
import {
  SNAPSHOT_KEYS,
  clearSnapshot,
  pluginSnapshotKey,
  readSnapshot,
  writeSnapshot,
} from "../js/snapshot-store.mjs";

function memoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

test("snapshot store round-trips JSON payloads", () => {
  const storage = memoryStorage();
  clearSnapshot(SNAPSHOT_KEYS.todos, storage);
  assert.equal(readSnapshot(SNAPSHOT_KEYS.todos, storage), null);
  assert.equal(
    writeSnapshot(
      SNAPSHOT_KEYS.todos,
      { tasks: [{ id: "1", title: "Call" }], today: "2026-11-20" },
      storage,
    ),
    true,
  );
  const body = readSnapshot(SNAPSHOT_KEYS.todos, storage);
  assert.equal(body.tasks[0].title, "Call");
  assert.equal(body.today, "2026-11-20");
  assert.ok(body.savedAt);
  clearSnapshot(SNAPSHOT_KEYS.todos, storage);
  assert.equal(readSnapshot(SNAPSHOT_KEYS.todos, storage), null);
});

test("snapshot keys stay stable", () => {
  assert.equal(SNAPSHOT_KEYS.plugins, "pa.snapshot.plugins");
  assert.equal(SNAPSHOT_KEYS.projects, "pa.snapshot.projects");
  assert.equal(SNAPSHOT_KEYS.todos, "pa.snapshot.todos");
});

test("pluginSnapshotKey derives a stable key from any plugin id", () => {
  assert.equal(pluginSnapshotKey("example-plugin"), "pa.snapshot.example-plugin");
  assert.equal(pluginSnapshotKey("my plugin"), "pa.snapshot.my-plugin");
});
