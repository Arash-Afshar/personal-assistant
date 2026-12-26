import assert from "node:assert/strict";
import test from "node:test";
import {
  consumePairTokenFromLocation,
  normalizeToken,
  parsePairingPayload,
  resolveCredentials,
} from "../js/pairing.mjs";
import {
  formatWorkingElapsed,
  isMessageComplete,
  messagesPollAfter,
  summarizeTools,
  thoughtPreview,
  timelineHtml,
  turnStatusHtml,
} from "../js/timeline.mjs";
import { isNearBottom } from "../js/dom.mjs";
import { memoryHtml } from "../js/memory.mjs";
import { offlineBannerHtml } from "../js/offline.mjs";
import { connectionErrorMessage, isAuthFailure } from "../js/api.mjs";

test("normalizeToken strips quotes and unicode dashes", () => {
  assert.equal(normalizeToken('  "ab\u2011cd" '), "ab-cd");
  assert.equal(normalizeToken("'tok'"), "tok");
  assert.equal(normalizeToken(null), "");
});

test("parsePairingPayload handles JSON, pa: URL, and rejects junk", () => {
  assert.deepEqual(parsePairingPayload('{"url":"http://h","token":" t "}'), { url: "http://h", token: "t" });
  assert.deepEqual(parsePairingPayload('{"token":"t"}', "http://fb"), { url: "http://fb", token: "t" });
  assert.deepEqual(parsePairingPayload("pa://x?url=http%3A%2F%2Fh&token=t"), { url: "http://h", token: "t" });
  assert.equal(parsePairingPayload(""), null);
  assert.equal(parsePairingPayload("{bad"), null);
  assert.equal(parsePairingPayload("plain"), null);
});

test("resolveCredentials prefers paste over server/token", () => {
  assert.deepEqual(
    resolveCredentials({ paste: '{"url":"http://p","token":"pt"}', server: "http://s", token: "tt", origin: "http://o" }),
    { url: "http://p", token: "pt" },
  );
  assert.deepEqual(resolveCredentials({ server: " http://s ", token: "tt" }), { url: "http://s", token: "tt" });
});

test("consumePairTokenFromLocation reads hash and query, clears fragment", () => {
  const replaced = [];
  const loc = { hash: "#pair=abc", search: "", pathname: "/chat" };
  const g = globalThis;
  const origHistory = g.history;
  g.history = { replaceState: (_s, _u, url) => replaced.push(url) };
  try { assert.equal(consumePairTokenFromLocation(loc), "abc"); } finally { g.history = origHistory; }
  assert.match(replaced[0], /\/chat/);
  assert.equal(consumePairTokenFromLocation({ hash: "", search: "?token=xyz", pathname: "/" }), "xyz");
  assert.equal(consumePairTokenFromLocation({ hash: "", search: "", pathname: "/" }), "");
});

test("isMessageComplete honors presentation.complete, else status", () => {
  assert.equal(isMessageComplete({ presentation: { complete: true }, status: "working" }), true);
  assert.equal(isMessageComplete({ presentation: { complete: false }, status: "done" }), false);
  assert.equal(isMessageComplete({ status: "working" }), false);
  assert.equal(isMessageComplete({ status: "done" }), true);
  assert.equal(isMessageComplete(null), true);
});

test("messagesPollAfter rewinds before oldest incomplete message", () => {
  assert.equal(messagesPollAfter([]), 0);
  assert.equal(messagesPollAfter([{ id: 3, status: "done" }, { id: 5, status: "done" }]), 5);
  assert.equal(messagesPollAfter([{ id: 3, status: "working" }, { id: 5, status: "done" }]), 2);
  assert.equal(messagesPollAfter([{ id: 1, status: "working" }]), 0);
});

test("thoughtPreview flattens markdown and truncates", () => {
  assert.equal(thoughtPreview("## Hello [link](http://x) **world**"), "Hello link world");
  assert.equal(thoughtPreview(""), "");
  assert.equal(thoughtPreview("one two three four five", 10), "one two…");
});

test("summarizeTools groups by bucket with singular/plural", () => {
  assert.equal(summarizeTools([]), "");
  assert.equal(summarizeTools([{ title: "Read" }]), "Read");
  assert.equal(summarizeTools([{ title: "Read a" }, { title: "read b" }]), "Read 2 files");
  assert.equal(summarizeTools([{ title: "Read a" }, { title: "Shell" }, { title: "Shell" }]), "Read 1 file and ran 2 commands");
  assert.match(summarizeTools([{ title: "Read a" }, { title: "Shell" }, { title: "grep x" }, { title: "Mystery" }]), /performed 2 other actions/);
});

test("formatWorkingElapsed formats s/m", () => {
  assert.equal(formatWorkingElapsed(0), "0s");
  assert.equal(formatWorkingElapsed(59999), "59s");
  assert.equal(formatWorkingElapsed(60000), "1m");
  assert.equal(formatWorkingElapsed(125000), "2m 5s");
  assert.equal(formatWorkingElapsed(-5), "0s");
});

test("turnStatusHtml shows working vs terminal labels", () => {
  assert.match(turnStatusHtml({ status: "working" }, { elapsedMs: 3000 }), /Working for <span[^>]*>3s<\/span>/);
  assert.match(turnStatusHtml({ status: "done" }), /Done/);
  assert.match(turnStatusHtml({ status: "failed" }), /Failed/);
  assert.match(turnStatusHtml({ status: "cancelled" }), /Stopped/);
});

test("timelineHtml renders thinking live and plans", () => {
  assert.match(timelineHtml({ status: "working", thought: "", timeline: [] }), /Thinking/);
  assert.match(timelineHtml({ status: "done", thought: "hi", timeline: [{ kind: "plan", text: "Do it" }] }), /Plan/);
  assert.equal(timelineHtml({ status: "done", thought: "", timeline: [] }), "");
});

test("isNearBottom respects threshold and null scroll", () => {
  assert.equal(isNearBottom(null), true);
  assert.equal(isNearBottom({ scrollTop: 100, clientHeight: 100, scrollHeight: 250 }), true);
  assert.equal(isNearBottom({ scrollTop: 0, clientHeight: 100, scrollHeight: 250 }), false);
});

test("memoryHtml escapes and shows empty states", () => {
  const html = memoryHtml({ profile: "<b>x</b>", projects: [{ name: "P", summary: "S" }], digests: [] });
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.match(html, />P</);
  assert.match(html, /No digests yet/);
  assert.match(memoryHtml({}), /No project memories yet/);
});

test("offlineBannerHtml precedence", () => {
  assert.match(offlineBannerHtml(true, true, { unauthorized: true }), /Session expired/);
  assert.match(offlineBannerHtml(true, false), /You're offline/);
  assert.match(offlineBannerHtml(false, true), /Bridge unreachable/);
  assert.match(offlineBannerHtml(false, false, { sidecarDown: true }), /sidecar is down/);
  assert.match(offlineBannerHtml(false, false, { sync: "synchronizing" }), /Catching up/);
  assert.equal(offlineBannerHtml(false, false), "");
});

test("api error helpers", () => {
  assert.equal(connectionErrorMessage(new Error("Failed to fetch")), "Could not connect to the server.");
  assert.equal(connectionErrorMessage(new Error("nope")), "nope");
  assert.equal(connectionErrorMessage(null), "Request failed");
  assert.equal(isAuthFailure({ status: 401 }), true);
  assert.equal(isAuthFailure({ status: 500 }), false);
});
