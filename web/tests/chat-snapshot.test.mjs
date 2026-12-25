import assert from "node:assert/strict";
import test from "node:test";
import {
  busyFromSnapshot,
  earliestWorkingStartedAt,
  mergeMessages,
  parseSseFrame,
} from "../js/chat.mjs";

test("busyFromSnapshot prefers explicit working flag over session state", () => {
  assert.equal(busyFromSnapshot({ working: true, session: { turn_state: "idle" } }), true);
  assert.equal(busyFromSnapshot({ working: false, session: { turn_state: "provider_running" } }), false);
});

test("busyFromSnapshot falls back to session.turn_state, idle means not busy", () => {
  assert.equal(busyFromSnapshot({ session: { turn_state: "provider_running" } }), true);
  assert.equal(busyFromSnapshot({ session: { turn_state: "idle" } }), false);
  assert.equal(busyFromSnapshot({}), false);
  assert.equal(busyFromSnapshot(null), false);
});

test("parseSseFrame keeps only data lines and joins multi-line payloads", () => {
  assert.equal(parseSseFrame("data: {\"a\":1}"), "{\"a\":1}");
  assert.equal(parseSseFrame("id: 3\ndata: line1\ndata: line2\nevent: x"), "line1\nline2");
  assert.equal(parseSseFrame(": heartbeat"), "");
});

test("mergeMessages appends new ids, patches existing in place, sorts by id", () => {
  const existing = [{ id: 2, body: "old", status: "working" }];
  const { messages, changed } = mergeMessages(existing, [
    { id: 1, body: "first", status: "done" },
    { id: 2, body: "new", status: "done" },
    { id: 2, body: "new", status: "done" },
    { body: "no id — ignored" },
  ]);
  assert.equal(changed, true);
  assert.deepEqual(messages.map((m) => m.id), [1, 2]);
  assert.equal(messages[1].body, "new");
  assert.equal(messages[1].status, "done");
  // Identical re-delivery is a no-op.
  assert.equal(mergeMessages(messages, [{ id: 2, body: "new", status: "done" }]).changed, false);
});

test("earliestWorkingStartedAt ignores complete messages and bad timestamps", () => {
  assert.equal(
    earliestWorkingStartedAt([
      { ts: "2026-01-02T00:00:00Z", status: "done" },
      { ts: "2026-01-01T00:00:00Z", status: "working" },
      { ts: "not-a-date", status: "working" },
    ]),
    Date.parse("2026-01-01T00:00:00Z"),
  );
  assert.equal(earliestWorkingStartedAt([]), null);
  assert.equal(earliestWorkingStartedAt(null), null);
});
