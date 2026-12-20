import assert from "node:assert/strict";
import test from "node:test";
import {
  appBadgeSupported,
  dismissBadgePrompt,
  isBadgePromptDismissed,
  isInstalledPwa,
  notificationPermission,
  requestBadgePermission,
  shouldOfferBadgePermission,
  syncAppBadge,
} from "../js/app-badge.mjs";

test("syncAppBadge sets a positive count", async () => {
  const calls = [];
  const nav = {
    setAppBadge: async (n) => {
      calls.push(["set", n]);
    },
    clearAppBadge: async () => {
      calls.push(["clear"]);
    },
  };
  await syncAppBadge(3, { navigator: nav });
  assert.deepEqual(calls, [["set", 3]]);
});

test("syncAppBadge clears when count is 0", async () => {
  const calls = [];
  const nav = {
    setAppBadge: async (n) => {
      calls.push(["set", n]);
    },
    clearAppBadge: async () => {
      calls.push(["clear"]);
    },
  };
  await syncAppBadge(0, { navigator: nav });
  assert.deepEqual(calls, [["clear"]]);
});

test("syncAppBadge floors and clamps negative / fractional values", async () => {
  const calls = [];
  const nav = {
    setAppBadge: async (n) => {
      calls.push(["set", n]);
    },
    clearAppBadge: async () => {
      calls.push(["clear"]);
    },
  };
  await syncAppBadge(2.9, { navigator: nav });
  await syncAppBadge(-1, { navigator: nav });
  assert.deepEqual(calls, [["set", 2], ["clear"]]);
});

test("syncAppBadge no-ops when Badging API is missing", async () => {
  await syncAppBadge(5, { navigator: {} });
  await syncAppBadge(0, { navigator: {} });
});

test("syncAppBadge swallows rejections", async () => {
  const nav = {
    setAppBadge: async () => {
      throw new Error("denied");
    },
    clearAppBadge: async () => {
      throw new Error("denied");
    },
  };
  await syncAppBadge(1, { navigator: nav });
  await syncAppBadge(0, { navigator: nav });
});

test("isInstalledPwa detects standalone navigator / display-mode", () => {
  assert.equal(isInstalledPwa({ navigator: { standalone: true } }), true);
  assert.equal(
    isInstalledPwa({
      navigator: {},
      matchMedia: (q) => ({ matches: q.includes("standalone") }),
    }),
    true,
  );
  assert.equal(isInstalledPwa({ navigator: {}, matchMedia: () => ({ matches: false }) }), false);
});

test("shouldOfferBadgePermission only when installed + API + default permission", () => {
  const store = new Map();
  const ls = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  const base = {
    navigator: { standalone: true, setAppBadge: async () => {} },
    Notification: { permission: "default" },
    localStorage: ls,
  };
  assert.equal(shouldOfferBadgePermission(base), true);
  assert.equal(
    shouldOfferBadgePermission({ ...base, Notification: { permission: "granted" } }),
    false,
  );
  assert.equal(
    shouldOfferBadgePermission({ ...base, navigator: { standalone: true } }),
    false,
  );
  dismissBadgePrompt({ localStorage: ls });
  assert.equal(isBadgePromptDismissed({ localStorage: ls }), true);
  assert.equal(shouldOfferBadgePermission(base), false);
});

test("requestBadgePermission forwards Notification.requestPermission", async () => {
  const Notification = {
    permission: "default",
    requestPermission: async () => {
      Notification.permission = "granted";
      return "granted";
    },
  };
  assert.equal(await requestBadgePermission({ Notification }), "granted");
  assert.equal(notificationPermission({ Notification }), "granted");
  assert.equal(appBadgeSupported({ navigator: { setAppBadge: async () => {} } }), true);
});
