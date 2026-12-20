import assert from "node:assert/strict";
import test from "node:test";
import {
  homeTiles,
  pluginsForOffline,
  isFeaturePlugin,
  mergePlugins,
  readCachedPlugins,
  writeCachedPlugins,
} from "../js/plugin.mjs";
import { SNAPSHOT_KEYS, clearSnapshot } from "../js/snapshot-store.mjs";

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

test("offline without cache only has built-in PA (+ Memory on home)", () => {
  const storage = memoryStorage();
  clearSnapshot(SNAPSHOT_KEYS.plugins, storage);
  const plugins = pluginsForOffline(storage);
  assert.equal(plugins.filter((plugin) => plugin.id !== "pa").length, 0);
  const tiles = homeTiles(plugins);
  assert.ok(tiles.some((plugin) => plugin.id === "pa"));
  assert.ok(tiles.some((plugin) => plugin.id === "memory"));
  assert.equal(isFeaturePlugin("example-plugin", plugins), false);
});

test("cached plugins round-trip with shellModule", () => {
  const storage = memoryStorage();
  clearSnapshot(SNAPSHOT_KEYS.plugins, storage);
  assert.equal(
    writeCachedPlugins(
      [{
        id: "example",
        name: "Example",
        subtitle: "Demo",
        symbol: "◆",
        hasUi: true,
        shellModule: "/plugin/example/example.mjs",
        styleHref: "/plugin/example/style.css",
      }],
      storage,
    ),
    true,
  );
  const cached = readCachedPlugins(storage);
  assert.equal(cached.find((plugin) => plugin.id === "example")?.shellModule, "/plugin/example/example.mjs");
  assert.equal(isFeaturePlugin("example", cached), true);
  const offline = pluginsForOffline(storage);
  assert.ok(offline.some((plugin) => plugin.id === "example"));
  assert.ok(mergePlugins(cached).some((plugin) => plugin.id === "pa"));
});
