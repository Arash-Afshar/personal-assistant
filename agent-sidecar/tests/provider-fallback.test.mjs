import test from "node:test";
import assert from "node:assert/strict";
import {
  registerProvider,
  createSession,
  runSessionTurn,
  releaseSession,
  getSessionFallback,
  isProviderFallbackError,
  fallbackProviderId,
  _agentsForTests,
} from "../src/providers/index.mjs";

// The registry is process-wide; each test registers fakes under unique ids
// and overrides "cursor" where needed.

function fakeCursor(createImpl, sendTurnImpl) {
  return {
    id: "cursor",
    label: "Fake Cursor",
    available: true,
    kind: "sdk",
    auth: "subscription",
    async create(opts) {
      return createImpl ? createImpl(opts) : { agentId: "cur-agent" };
    },
    async sendTurn(handle, { text, onEvent }) {
      return sendTurnImpl ? sendTurnImpl(handle, { text, onEvent }) : undefined;
    },
  };
}

test.beforeEach(() => {
  delete process.env.PA_FALLBACK_PROVIDER;
});

test.after(() => {
  delete process.env.PA_FALLBACK_PROVIDER;
});

// ---------------------------------------------------------------------------
// isProviderFallbackError
// ---------------------------------------------------------------------------

test("isProviderFallbackError matches account/quota failures", () => {
  const quotaErrors = [
    "plan_required: subscription exhausted",
    "Cursor needs a paid plan",
    "402 Payment Required",
    "usage limit exceeded for this billing period",
    "Grok Build sign-in expired",
    "Grok Build is not signed in",
    "unauthorized: invalid API key",
    "rate limit exceeded",
    "insufficient credits",
  ];
  for (const message of quotaErrors) {
    assert.equal(isProviderFallbackError(new Error(message)), true, message);
  }
});

test("isProviderFallbackError ignores non-account failures", () => {
  const bugs = [
    "TypeError: x is not a function",
    "ENOENT: no such file or directory",
    "socket hang up",
    "ECONNREFUSED 127.0.0.1:8791",
  ];
  for (const message of bugs) {
    assert.equal(isProviderFallbackError(new Error(message)), false, message);
  }
  assert.equal(isProviderFallbackError(null), false);
  assert.equal(isProviderFallbackError(undefined), false);
});

test("fallbackProviderId defaults to cursor and honors env", () => {
  delete process.env.PA_FALLBACK_PROVIDER;
  assert.equal(fallbackProviderId(), "cursor");
  process.env.PA_FALLBACK_PROVIDER = "Claude";
  assert.equal(fallbackProviderId(), "claude");
  process.env.PA_FALLBACK_PROVIDER = "";
  assert.equal(fallbackProviderId(), "");
});

// ---------------------------------------------------------------------------
// createSession fallback
// ---------------------------------------------------------------------------

test("createSession falls back when the primary create fails with a quota error", async () => {
  process.env.PA_FALLBACK_PROVIDER = "fbcreate";
  registerProvider("cursor", fakeCursor(() => {
    throw new Error("plan_required: subscription exhausted");
  }));
  registerProvider("fbcreate", {
    id: "fbcreate",
    label: "Fallback Create",
    available: true,
    kind: "rpc",
    async create() {
      return { agentId: "fb-agent-1" };
    },
  });

  const res = await createSession({
    sessionId: "s-create-fallback",
    cwd: "/tmp",
    provider: "cursor",
  });
  assert.equal(res.provider, "fbcreate");
  assert.equal(res.fellBackFrom, "cursor");
  assert.match(res.fallbackReason, /plan_required/);
  assert.equal(_agentsForTests.get("s-create-fallback").provider, "fbcreate");
  assert.equal(getSessionFallback("s-create-fallback").provider, "fbcreate");

  // Sticky: later ensure_session calls for this chat stay on the fallback.
  const again = await createSession({
    sessionId: "s-create-fallback",
    cwd: "/tmp",
    provider: "cursor",
    resumeId: "fb-agent-1",
  });
  assert.equal(again.provider, "fbcreate");
  assert.equal(again.reused, true);

  await releaseSession("s-create-fallback");
});

test("createSession does NOT fall back on non-quota create errors", async () => {
  process.env.PA_FALLBACK_PROVIDER = "fbnever";
  let fallbackCalls = 0;
  registerProvider("cursor", fakeCursor(() => {
    throw new Error("TypeError: bad config shape");
  }));
  registerProvider("fbnever", {
    id: "fbnever",
    available: true,
    kind: "rpc",
    async create() {
      fallbackCalls += 1;
      return { agentId: "x" };
    },
  });

  await assert.rejects(
    createSession({ sessionId: "s-create-nofb", cwd: "/tmp", provider: "cursor" }),
    /bad config shape/,
  );
  assert.equal(fallbackCalls, 0);
  assert.equal(getSessionFallback("s-create-nofb"), null);
});

test("createSession skips an unavailable or unknown fallback", async () => {
  registerProvider("cursor", fakeCursor(() => {
    throw new Error("plan_required");
  }));
  registerProvider("fbghost", { id: "fbghost", available: false, kind: "acp" });

  process.env.PA_FALLBACK_PROVIDER = "fbghost";
  await assert.rejects(
    createSession({ sessionId: "s-fb-unavail", cwd: "/tmp", provider: "cursor" }),
    /plan_required/,
  );

  process.env.PA_FALLBACK_PROVIDER = "fbmissing"; // never registered
  await assert.rejects(
    createSession({ sessionId: "s-fb-missing", cwd: "/tmp", provider: "cursor" }),
    /plan_required/,
  );

  process.env.PA_FALLBACK_PROVIDER = ""; // disabled
  await assert.rejects(
    createSession({ sessionId: "s-fb-disabled", cwd: "/tmp", provider: "cursor" }),
    /plan_required/,
  );
});

test("createSession reports when the fallback also fails", async () => {
  process.env.PA_FALLBACK_PROVIDER = "fbdual";
  registerProvider("cursor", fakeCursor(() => {
    throw new Error("plan_required");
  }));
  registerProvider("fbdual", {
    id: "fbdual",
    available: true,
    kind: "rpc",
    async create() {
      throw new Error("pi exited with code 1");
    },
  });

  await assert.rejects(
    createSession({ sessionId: "s-fb-bothfail", cwd: "/tmp", provider: "cursor" }),
    /plan_required.*fbdual.*pi exited with code 1/s,
  );
});

// ---------------------------------------------------------------------------
// runSessionTurn mid-turn fallback
// ---------------------------------------------------------------------------

test("runSessionTurn retries once on the fallback after a quota error with no output", async () => {
  process.env.PA_FALLBACK_PROVIDER = "fbmid";
  registerProvider("cursor", fakeCursor(null, () => {
    throw new Error("402: usage limit exceeded");
  }));
  registerProvider("fbmid", {
    id: "fbmid",
    label: "Mid Fallback",
    available: true,
    kind: "rpc",
    async create() {
      return { agentId: "fbmid-agent" };
    },
    async sendTurn(handle, { text, onEvent }) {
      assert.match(text, /hello there/);
      await onEvent({ type: "text-delta", text: "reply from fallback" });
    },
  });

  await createSession({ sessionId: "s-mid", cwd: "/tmp", provider: "cursor" });
  const events = [];
  const result = await runSessionTurn({
    sessionId: "s-mid",
    text: "hello there",
    turnId: "t-mid",
    onEvent: async (e) => events.push(e),
  });

  assert.equal(result.fellBack, "fbmid");
  const types = events.map((e) => e.type);
  assert.deepEqual(types, ["started", "thinking", "message", "done"]);
  assert.equal(events[1].text.includes("Falling back"), true);
  assert.equal(events[2].text, "reply from fallback");
  assert.equal(events.every((e) => e.turnId === "t-mid"), true);
  assert.equal(getSessionFallback("s-mid").provider, "fbmid");
  // The chat is now pinned: the fallback handle is the live one.
  assert.equal(_agentsForTests.get("s-mid").provider, "fbmid");
  assert.equal(_agentsForTests.get("s-mid").busy, false);

  await releaseSession("s-mid");
});

test("runSessionTurn does NOT fall back after content was already streamed", async () => {
  process.env.PA_FALLBACK_PROVIDER = "fbmid2";
  registerProvider("cursor", fakeCursor(null, async (handle, { onEvent }) => {
    await onEvent({ type: "text-delta", text: "partial answer" });
    throw new Error("subscription expired mid-stream");
  }));
  let fallbackCalls = 0;
  registerProvider("fbmid2", {
    id: "fbmid2",
    available: true,
    kind: "rpc",
    async create() {
      fallbackCalls += 1;
      return { agentId: "x" };
    },
  });

  await createSession({ sessionId: "s-mid-content", cwd: "/tmp", provider: "cursor" });
  const events = [];
  await assert.rejects(
    runSessionTurn({
      sessionId: "s-mid-content",
      text: "keep going",
      turnId: "t-mid2",
      onEvent: async (e) => events.push(e),
    }),
    /subscription expired mid-stream/,
  );
  assert.equal(fallbackCalls, 0);
  const errorEvent = events.find((e) => e.type === "error");
  assert.ok(errorEvent);
  assert.match(errorEvent.error, /subscription expired mid-stream/);
  assert.equal(getSessionFallback("s-mid-content"), null);

  await releaseSession("s-mid-content");
});

test("runSessionTurn does NOT fall back on non-quota errors", async () => {
  process.env.PA_FALLBACK_PROVIDER = "fbmid3";
  registerProvider("cursor", fakeCursor(null, () => {
    throw new Error("TypeError: provider bug");
  }));
  let fallbackCalls = 0;
  registerProvider("fbmid3", {
    id: "fbmid3",
    available: true,
    kind: "rpc",
    async create() {
      fallbackCalls += 1;
      return { agentId: "x" };
    },
  });

  await createSession({ sessionId: "s-mid-bug", cwd: "/tmp", provider: "cursor" });
  const events = [];
  await assert.rejects(
    runSessionTurn({
      sessionId: "s-mid-bug",
      text: "boom",
      turnId: "t-mid3",
      onEvent: async (e) => events.push(e),
    }),
    /TypeError: provider bug/,
  );
  assert.equal(fallbackCalls, 0);
  const errorEvent = events.find((e) => e.type === "error");
  assert.match(errorEvent.error, /TypeError: provider bug/);

  await releaseSession("s-mid-bug");
});

test("runSessionTurn does NOT fall back once a terminal error was emitted", async () => {
  process.env.PA_FALLBACK_PROVIDER = "fbmid5";
  // The provider surfaces a terminal error event and then throws a
  // fallback-eligible quota error. terminal is already set, so the registry
  // must not fall back (that would emit a thinking notice after termination
  // and leave the stream without a done).
  registerProvider("cursor", fakeCursor(null, async (handle, { onEvent }) => {
    await onEvent({ type: "error", error: "quota exceeded" });
    throw new Error("quota exceeded");
  }));
  let fallbackCalls = 0;
  registerProvider("fbmid5", {
    id: "fbmid5",
    available: true,
    kind: "rpc",
    async create() {
      fallbackCalls += 1;
      return { agentId: "x" };
    },
  });

  await createSession({ sessionId: "s-mid-term", cwd: "/tmp", provider: "cursor" });
  const events = [];
  await assert.rejects(
    runSessionTurn({
      sessionId: "s-mid-term",
      text: "keep going",
      turnId: "t-mid5",
      onEvent: async (e) => events.push(e),
    }),
    /quota exceeded/,
  );
  assert.equal(fallbackCalls, 0);
  const errorEvents = events.filter((e) => e.type === "error");
  assert.equal(errorEvents.length, 1, "terminal error emitted exactly once");
  assert.equal(events.some((e) => e.type === "thinking"), false);
  assert.equal(getSessionFallback("s-mid-term"), null);

  await releaseSession("s-mid-term");
});

test("runSessionTurn emits an error when the fallback also fails", async () => {
  process.env.PA_FALLBACK_PROVIDER = "fbmid4";
  registerProvider("cursor", fakeCursor(null, () => {
    throw new Error("plan_required");
  }));
  registerProvider("fbmid4", {
    id: "fbmid4",
    available: true,
    kind: "rpc",
    async create() {
      throw new Error("pi binary missing");
    },
  });

  await createSession({ sessionId: "s-mid-both", cwd: "/tmp", provider: "cursor" });
  const events = [];
  await assert.rejects(
    runSessionTurn({
      sessionId: "s-mid-both",
      text: "hi",
      turnId: "t-mid4",
      onEvent: async (e) => events.push(e),
    }),
    /plan_required.*fbmid4.*pi binary missing/s,
  );
  const errorEvent = events.find((e) => e.type === "error");
  assert.match(errorEvent.error, /fbmid4 fallback also failed/);

  await releaseSession("s-mid-both");
});