import assert from "node:assert/strict";
import test from "node:test";
import {
  cancelSession,
  createSession,
  listBusyTurns,
  registerProvider,
  releaseSession,
  runSessionTurn,
  _agentsForTests,
} from "../src/providers/index.mjs";

function registerFake(id, extra = {}) {
  let creates = 0;
  let hanging = extra.hanging || null;
  registerProvider(id, {
    id,
    available: true,
    async create({ cwd, model, resumeId }) {
      creates += 1;
      return {
        cwd,
        model: model || "auto",
        agentId: resumeId || `agent-${creates}`,
      };
    },
    async sendTurn(handle, { onEvent }) {
      if (hanging) {
        await hanging.wait;
      }
      if (onEvent) await onEvent({ type: "text-delta", text: "ok" });
      if (onEvent) await onEvent({ type: "done", result: null });
    },
    async cancel() {
      hanging?.release?.();
    },
    async close() {},
  });
  return {
    creates: () => creates,
    setHanging(h) {
      hanging = h;
    },
  };
}

test("createSession reuses a matching handle and recreates on cwd change", async () => {
  const fake = registerFake("fake-reuse");
  const a = await createSession({
    sessionId: "s-reuse",
    cwd: "/tmp/a",
    provider: "fake-reuse",
    model: "auto",
  });
  assert.equal(a.reused, false);
  assert.equal(fake.creates(), 1);
  const b = await createSession({
    sessionId: "s-reuse",
    cwd: "/tmp/a",
    provider: "fake-reuse",
    model: "auto",
    resumeId: a.agentId,
  });
  assert.equal(b.reused, true);
  assert.equal(fake.creates(), 1);
  const c = await createSession({
    sessionId: "s-reuse",
    cwd: "/tmp/b",
    provider: "fake-reuse",
    model: "auto",
  });
  assert.equal(c.reused, false);
  assert.equal(fake.creates(), 2);
  await releaseSession("s-reuse");
});

test("busy list includes in-flight turnId and cancel unblocks the next turn", async () => {
  let releaseHang;
  const wait = new Promise((resolve) => {
    releaseHang = resolve;
  });
  registerFake("fake-busy", { hanging: { wait, release: releaseHang } });
  await createSession({
    sessionId: "s-busy",
    cwd: "/tmp/c",
    provider: "fake-busy",
    model: "auto",
  });

  const events = [];
  const first = runSessionTurn({
    sessionId: "s-busy",
    text: "one",
    turnId: "turn-1",
    onEvent: async (e) => events.push(e),
  });

  await new Promise((r) => setTimeout(r, 20));
  const busy = listBusyTurns();
  assert.equal(busy.some((row) => row.sessionId === "s-busy" && row.turnId === "turn-1"), true);

  await cancelSession("s-busy");
  await first;

  const secondEvents = [];
  await runSessionTurn({
    sessionId: "s-busy",
    text: "two",
    turnId: "turn-2",
    onEvent: async (e) => secondEvents.push(e),
  });
  assert.equal(secondEvents.some((e) => e.type === "done" && e.turnId === "turn-2"), true);
  assert.equal(listBusyTurns().some((row) => row.sessionId === "s-busy"), false);
  await releaseSession("s-busy");
});

test("runExclusive serializes two turns on the same session", async () => {
  registerFake("fake-serial");
  await createSession({
    sessionId: "s-serial",
    cwd: "/tmp/d",
    provider: "fake-serial",
    model: "auto",
  });
  const order = [];
  await Promise.all([
    runSessionTurn({
      sessionId: "s-serial",
      text: "a",
      turnId: "t-a",
      onEvent: async (e) => {
        if (e.type === "started") order.push("a");
      },
    }),
    runSessionTurn({
      sessionId: "s-serial",
      text: "b",
      turnId: "t-b",
      onEvent: async (e) => {
        if (e.type === "started") order.push("b");
      },
    }),
  ]);
  assert.deepEqual(order, ["a", "b"]);
  assert.equal(_agentsForTests.has("s-serial"), true);
  await releaseSession("s-serial");
});
