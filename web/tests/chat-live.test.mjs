import assert from "node:assert/strict";
import test from "node:test";
import {
  busyFromSnapshot,
  composerHtml,
  createChatLive,
  earliestWorkingStartedAt,
  isMessageComplete,
  mergeMessages,
  messageFilesHtml,
  messagesHtml,
  messagesPollAfter,
  workingHtml,
} from "../js/chat.mjs";
import {
  formatWorkingElapsed,
  summarizeTools,
  thoughtPreview,
  timelineHtml,
  turnStatusHtml,
} from "../js/timeline.mjs";

test("messagesPollAfter rewinds to include incomplete messages", () => {
  assert.equal(messagesPollAfter([{ id: 1, status: "done" }, { id: 2, status: "done" }]), 2);
  assert.equal(
    messagesPollAfter([
      { id: 1, status: "done" },
      { id: 2, status: "working" },
    ]),
    1,
  );
  assert.equal(
    messagesPollAfter([{ id: 5, presentation: { complete: false } }]),
    4,
  );
});

test("mergeMessages patches timeline in place", () => {
  const existing = [{
    id: 2,
    direction: "agent",
    body: "",
    status: "working",
    timeline: [{ kind: "tool", title: "read", status: "running" }],
  }];
  const { messages, changed } = mergeMessages(existing, [{
    id: 2,
    body: "Hello",
    status: "working",
    timeline: [
      { kind: "tool", title: "read", status: "done" },
      { kind: "tool", title: "edit", status: "running" },
    ],
  }]);
  assert.equal(changed, true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].timeline.length, 2);
  assert.equal(messages[0].body, "Hello");
});

test("timelineHtml keeps tools collapsed with live shine while working", () => {
  const html = timelineHtml({
    status: "working",
    thought: "",
    timeline: [{ kind: "tool", title: "Shell", status: "running", detail: "ls" }],
  });
  assert.match(html, /work-log/);
  assert.match(html, /live-shine/);
  assert.match(html, /Shell/);
  assert.match(html, /work-tool/);
  assert.doesNotMatch(html, /<details class="work-tool[^"]*" open/);
  assert.doesNotMatch(html, /work-live/);
});

test("timelineHtml collapses completed multi-tool turns", () => {
  const html = timelineHtml({
    status: "done",
    timeline: [
      { kind: "tool", title: "Read a.py", status: "done", detail: "…" },
      { kind: "tool", title: "Read b.py", status: "done", detail: "…" },
      { kind: "tool", title: "Shell npm test", status: "done", detail: "ok" },
    ],
  });
  assert.match(html, /work-group/);
  assert.match(html, /Read 2 files/);
  assert.doesNotMatch(html, /live-shine/);
  assert.doesNotMatch(html, /activity-pulse/);
});

test("timelineHtml does not force-open thinking and uses pulse instead of text shine", () => {
  const html = timelineHtml({
    status: "working",
    thought: "Considering options carefully for the next move",
    timeline: [],
  });
  assert.match(html, /work-thinking/);
  assert.doesNotMatch(html, /<details class="work-thinking" open/);
  assert.match(html, /Considering/);
  assert.match(html, /activity-pulse/);
  assert.doesNotMatch(html, /live-shine/);
});

test("timelineHtml drops live thinking once the answer streams", () => {
  const html = timelineHtml({
    status: "working",
    thought: "Still thinking text",
    body: "Here is the answer",
    timeline: [],
  });
  assert.match(html, /work-thinking/);
  assert.doesNotMatch(html, /activity-pulse/);
  assert.doesNotMatch(html, /work-live/);
});

test("timelineHtml respects presentation.complete over status", () => {
  const html = timelineHtml({
    status: "working",
    presentation: { complete: true },
    thought: "Finished thought",
    timeline: [{ kind: "tool", title: "Shell", status: "running" }],
  });
  assert.doesNotMatch(html, /activity-pulse/);
  assert.doesNotMatch(html, /live-shine/);
});

test("messagesHtml renders assistant work log + answer + Done", () => {
  const html = messagesHtml([
    { id: 1, direction: "user", body: "hi" },
    {
      id: 2,
      direction: "agent",
      status: "done",
      body: "All set",
      presentation: { complete: true, answer: "All set", steps: [] },
      timeline: [{ kind: "tool", title: "read", status: "done" }],
    },
  ]);
  assert.match(html, /msg-user/);
  assert.match(html, /work-log/);
  assert.match(html, /All set/);
  assert.match(html, /turn-status done/);
  assert.match(html, />Done</);
  assert.match(html, /msg-agent complete/);
});

test("messagesHtml renders download chips for agent files", () => {
  const html = messagesHtml([
    {
      id: 3,
      direction: "agent",
      status: "done",
      body: "Here you go",
      presentation: { complete: true, answer: "Here you go" },
      files: [
        {
          id: "abc",
          name: "report.md",
          mime: "text/markdown",
          bytes: 2048,
          url: "/api/sessions/s1/files/abc",
        },
      ],
    },
  ]);
  assert.match(html, /msg-files/);
  assert.match(html, /msg-file-chip/);
  assert.match(html, /report\.md/);
  assert.match(html, /\/api\/sessions\/s1\/files\/abc/);
  assert.match(html, /download="report\.md"/);
  assert.match(html, /data-mime="text\/markdown"/);
});

test("messageFilesHtml is empty without files", () => {
  assert.equal(messageFilesHtml({ body: "x" }), "");
  assert.equal(messageFilesHtml({ files: [] }), "");
});

test("messagesHtml shows Working for timer while incomplete", () => {
  const html = messagesHtml(
    [{ id: 1, direction: "agent", status: "working", body: "", timeline: [] }],
    { elapsedMs: 12_000 },
  );
  assert.match(html, /turn-status working/);
  assert.match(html, /Working for/);
  assert.match(html, /data-working-timer/);
  assert.match(html, /12s/);
  assert.match(html, /msg-agent live/);
});

test("workingHtml hides duplicate spinner when agent row is live", () => {
  assert.match(workingHtml(true, [], { elapsedMs: 4000 }), /Working for/);
  assert.match(workingHtml(true, [], { elapsedMs: 4000 }), /4s/);
  assert.equal(
    workingHtml(true, [{ id: 1, direction: "agent", status: "working" }]),
    "",
  );
  assert.equal(isMessageComplete({ status: "working" }), false);
  assert.equal(isMessageComplete({ presentation: { complete: true }, status: "working" }), true);
});

test("turnStatusHtml and formatWorkingElapsed", () => {
  assert.equal(formatWorkingElapsed(0), "0s");
  assert.equal(formatWorkingElapsed(65_000), "1m 5s");
  assert.match(turnStatusHtml({ status: "working" }, { elapsedMs: 3000 }), /3s/);
  assert.match(turnStatusHtml({ status: "done" }), /Done/);
  assert.match(turnStatusHtml({ status: "cancelled" }), /Stopped/);
  assert.match(turnStatusHtml({ status: "failed" }), /Failed/);
});

test("earliestWorkingStartedAt uses incomplete message timestamps", () => {
  const older = "2026-01-01T00:00:00.000Z";
  const newer = "2026-01-01T00:05:00.000Z";
  assert.equal(
    earliestWorkingStartedAt([
      { id: 1, status: "done", ts: older },
      { id: 2, status: "working", ts: newer },
      { id: 3, status: "working", ts: older },
    ]),
    Date.parse(older),
  );
  assert.equal(earliestWorkingStartedAt([{ id: 1, status: "done", ts: older }]), null);
});

test("composer shows Stop while working", () => {
  const idle = composerHtml({ draft: "hi" });
  assert.match(idle, /data-send/);
  assert.match(idle, /composer-panel/);
  assert.match(idle, /data-attach/);
  assert.doesNotMatch(idle, /data-stop/);

  const working = composerHtml({ draft: "", working: true });
  assert.match(working, /data-stop/);
  assert.match(working, /Stop/);
  assert.doesNotMatch(working, /data-send/);

  const stopping = composerHtml({ working: true, stopping: true });
  assert.match(stopping, /Stopping/);
});

test("summarizeTools and thoughtPreview helpers", () => {
  assert.equal(
    summarizeTools([
      { title: "Read a.py" },
      { title: "Read b.py" },
      { title: "Shell ls" },
    ]),
    "Read 2 files and ran 1 command",
  );
  assert.doesNotMatch(thoughtPreview("**Heading**\n\nMore"), /\*\*/);
});

test("busyFromSnapshot follows turn_state, not leftover working rows", () => {
  assert.equal(busyFromSnapshot({ working: true }), true);
  assert.equal(busyFromSnapshot({ session: { turn_state: "idle" } }), false);
  assert.equal(busyFromSnapshot({ session: { turn_state: "provider_running" } }), true);
});

test("createChatLive notifies idle busy on snapshot", async () => {
  class FakeEventSource {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.onopen = null;
    }
    close() {}
  }

  const seen = { busy: [] };
  const live = createChatLive({
    sessionId: "idle",
    fetchJson: async () => ({
      session: { id: "idle", turn_state: "idle" },
      messages: [],
      eventSeq: 0,
      working: false,
    }),
    eventSourceFactory: () => new FakeEventSource(),
    onBusy: (busy) => seen.busy.push(busy),
  });

  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(seen.busy, [false]);
  live.close();
});

test("createChatLive snapshots then applies sequenced SSE", async () => {
  const sources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.onmessage = null;
      this.onerror = null;
      this.onopen = null;
      this.closed = false;
      sources.push(this);
    }
    close() {
      this.closed = true;
    }
  }

  const seen = { busy: [], messages: [], sessions: [], sync: [] };
  const live = createChatLive({
    sessionId: "abc",
    fetchJson: async () => ({
      session: { id: "abc", turn_state: "provider_running" },
      messages: [{ id: 1, direction: "agent", status: "working", body: "" }],
      eventSeq: 3,
      working: true,
      sync: "snapshot",
    }),
    eventSourceFactory: (url) => new FakeEventSource(url),
    onBusy: (busy) => seen.busy.push(busy),
    onMessages: (msgs) => seen.messages.push(msgs),
    onSession: (session) => seen.sessions.push(session),
    onSync: (sync) => seen.sync.push(sync),
  });

  await new Promise((r) => setTimeout(r, 0));
  assert.equal(seen.busy.at(-1), true);
  assert.equal(seen.messages[0][0].id, 1);
  assert.equal(sources.length, 1);
  assert.match(sources[0].url, /after=3/);

  sources[0].onmessage({
    data: JSON.stringify({
      type: "done",
      seq: 4,
      working: false,
      session: { id: "abc", turn_state: "idle" },
      message: { id: 1, direction: "agent", status: "done", body: "Hi" },
    }),
  });
  assert.equal(seen.busy.at(-1), false);
  assert.equal(seen.sync.includes("live"), true);
  live.close();
});

test("createChatLive goes live on SSE open without a payload", async () => {
  const sources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.onmessage = null;
      this.onerror = null;
      this.onopen = null;
      this.closed = false;
      sources.push(this);
      queueMicrotask(() => {
        if (!this.closed) this.onopen?.();
      });
    }
    close() {
      this.closed = true;
    }
  }

  const seen = { sync: [] };
  const live = createChatLive({
    sessionId: "idle",
    fetchJson: async () => ({
      session: { id: "idle", turn_state: "idle" },
      messages: [],
      eventSeq: 0,
      working: false,
    }),
    eventSourceFactory: (url) => new FakeEventSource(url),
    onSync: (sync) => seen.sync.push(sync),
  });

  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sources.length, 1);
  assert.ok(seen.sync.includes("synchronizing"));
  assert.equal(seen.sync.at(-1), "live");
  live.close();
});

test("createChatLive goes live on synchronized marker", async () => {
  const sources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.onmessage = null;
      this.onerror = null;
      this.onopen = null;
      this.closed = false;
      sources.push(this);
    }
    close() {
      this.closed = true;
    }
  }

  const seen = { sync: [] };
  const live = createChatLive({
    sessionId: "idle",
    fetchJson: async () => ({
      session: { id: "idle", turn_state: "idle" },
      messages: [],
      eventSeq: 2,
      working: false,
    }),
    eventSourceFactory: (url) => new FakeEventSource(url),
    onSync: (sync) => seen.sync.push(sync),
  });

  await new Promise((r) => setTimeout(r, 0));
  assert.equal(seen.sync.at(-1), "synchronizing");
  sources[0].onmessage({ data: JSON.stringify({ type: "synchronized" }) });
  assert.equal(seen.sync.at(-1), "live");
  live.close();
});
