import assert from "node:assert/strict";
import test from "node:test";
import { createScreenWakeLock } from "../js/wake-lock.mjs";

function mockGlobals({ requestImpl, visibilityState = "visible" } = {}) {
  const listeners = new Map();
  const document = {
    visibilityState,
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };
  const released = [];
  const wakeLock = {
    request: async (type) => {
      assert.equal(type, "screen");
      if (requestImpl) return requestImpl();
      const lock = {
        released: false,
        addEventListener() {},
        async release() {
          this.released = true;
          released.push(this);
        },
      };
      return lock;
    },
  };
  return {
    globals: { navigator: { wakeLock }, document },
    listeners,
    released,
  };
}

test("createScreenWakeLock requests and releases a screen lock", async () => {
  const { globals, released, listeners } = mockGlobals();
  const lock = createScreenWakeLock(globals);
  await lock.setActive(true);
  assert.equal(lock.wanted, true);
  assert.equal(lock.active, true);
  assert.equal(listeners.has("visibilitychange"), true);

  await lock.setActive(false);
  assert.equal(lock.wanted, false);
  assert.equal(lock.active, false);
  assert.equal(released.length, 1);
  assert.equal(listeners.has("visibilitychange"), false);
});

test("createScreenWakeLock no-ops when the API is missing", async () => {
  const lock = createScreenWakeLock({ navigator: {}, document: { visibilityState: "visible" } });
  await lock.setActive(true);
  assert.equal(lock.wanted, true);
  assert.equal(lock.active, false);
  await lock.setActive(false);
  assert.equal(lock.wanted, false);
});
