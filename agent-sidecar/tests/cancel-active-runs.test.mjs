import test from "node:test";
import assert from "node:assert/strict";
import {
  cancelActiveCursorRuns,
  listAllCursorRuns,
} from "../src/providers/cursor.mjs";

/**
 * Mirrors the real Cursor local store + t3code's test mock:
 * runs are oldest-first, default page size 50, opaque offset cursor.
 */
function makeStore(runs) {
  const stored = runs.map((run) => ({ ...run }));
  const ops = [];
  return {
    ops,
    listRuns: async (_agentId, options = {}) => {
      ops.push("listRuns");
      const offset = options.cursor === undefined ? 0 : Number(options.cursor);
      const end = offset + (options.limit ?? 50);
      return {
        items: stored.slice(offset, end),
        ...(end < stored.length ? { nextCursor: String(end) } : {}),
      };
    },
    cancelRun: async (runId) => {
      ops.push("cancelRun");
      const idx = stored.findIndex((run) => run.id === runId);
      if (idx >= 0) stored[idx] = { ...stored[idx], status: "cancelled" };
    },
    stored,
  };
}

test("listAllCursorRuns pages past the default 50 oldest runs", async () => {
  const store = makeStore([
    ...Array.from({ length: 50 }, (_, i) => ({
      id: `run-old-${i}`,
      status: i === 0 ? "cancelled" : "finished",
    })),
    { id: "run-stale", status: "running" },
  ]);
  const items = await listAllCursorRuns("agent-x", "/tmp", store);
  assert.equal(items.length, 51);
  assert.equal(items.at(-1).id, "run-stale");
  assert.equal(store.ops.filter((op) => op === "listRuns").length, 2);
});

test("cancelActiveCursorRuns finds the active run on the last page (t3code)", async () => {
  const store = makeStore([
    ...Array.from({ length: 50 }, (_, i) => ({
      id: `run-old-${i}`,
      status: "finished",
    })),
    { id: "run-stale", status: "running" },
  ]);
  const cancelled = await cancelActiveCursorRuns("agent-x", "/tmp", store);
  assert.equal(cancelled, 1);
  assert.deepEqual(store.ops, ["listRuns", "listRuns", "cancelRun"]);
  assert.equal(store.stored.at(-1).status, "cancelled");
});

test("cancelActiveCursorRuns clears every running/queued run across pages", async () => {
  const store = makeStore([
    { id: "run-a", status: "running" },
    ...Array.from({ length: 49 }, (_, i) => ({ id: `run-mid-${i}`, status: "finished" })),
    { id: "run-b", status: "queued" },
  ]);
  const cancelled = await cancelActiveCursorRuns("agent-x", "/tmp", store);
  assert.equal(cancelled, 2);
  assert.equal(store.stored[0].status, "cancelled");
  assert.equal(store.stored.at(-1).status, "cancelled");
});

test("first-page-only cancel would miss the stale run (documents the bug)", async () => {
  const store = makeStore([
    ...Array.from({ length: 50 }, (_, i) => ({ id: `run-old-${i}`, status: "finished" })),
    { id: "run-stale", status: "running" },
  ]);
  const firstPage = await store.listRuns("agent-x", { limit: 20 });
  const activeOnFirstPage = firstPage.items.filter((run) => run.status === "running");
  assert.equal(activeOnFirstPage.length, 0);
  const cancelled = await cancelActiveCursorRuns("agent-x", "/tmp", store);
  assert.equal(cancelled, 1);
});
