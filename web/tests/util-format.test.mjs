import assert from "node:assert/strict";
import test from "node:test";
import {
  escapeHtml,
  formatInline,
  formatMessageBody,
  formatPlainBlocks,
  safeHttpHref,
  sanitizeHtml,
  splitTableRow,
} from "../js/util.mjs";

test("splitTableRow trims pipes and cells", () => {
  assert.deepEqual(splitTableRow("| Niche | Sprint | Ready |"), ["Niche", "Sprint", "Ready"]);
  assert.deepEqual(splitTableRow("A | B"), ["A", "B"]);
});

test("formatPlainBlocks renders GFM status tables", () => {
  const md = [
    "| Niche | Sprint | Ready | Snapshot |",
    "| --- | --- | --- | --- |",
    "| Weather | Day 2/5 · watch | Not yet | 12:04 UTC |",
    "| NBA sports | Day 1/5 · watch | Not yet | 12:04 UTC |",
  ].join("\n");
  const html = formatPlainBlocks(md);
  assert.match(html, /class="md-table-wrap"/);
  assert.match(html, /<table class="md-table">/);
  assert.match(html, /data-label="Niche"/);
  assert.match(html, /data-label="Sprint"/);
  assert.match(html, />Weather</);
  assert.match(html, /Day 2\/5 · watch/);
  assert.doesNotMatch(html, /\| Niche \|/);
});

test("formatMessageBody keeps fenced code out of table parsing", () => {
  const md = [
    "Status:",
    "",
    "| Niche | Ready |",
    "| --- | --- |",
    "| Weather | No |",
    "",
    "```",
    "| not | a | table |",
    "| --- | --- | --- |",
    "```",
  ].join("\n");
  const html = formatMessageBody(md);
  assert.match(html, /class="md-table-wrap"/);
  assert.match(html, /<pre class="code"><code>\| not \| a \| table \|/);
  assert.equal((html.match(/md-table-wrap/g) || []).length, 1);
});

test("formatMessageBody still formats bold and links around tables", () => {
  const md = "**Status** report\n\n| A | B |\n| --- | --- |\n| 1 | https://example.com |\n";
  const html = formatMessageBody(md);
  assert.match(html, /<strong>Status<\/strong>/);
  assert.match(html, /href="https:\/\/example\.com\/?"/);
});

test("escapeHtml escapes attribute-breaking characters", () => {
  assert.equal(escapeHtml(`a&b<c>"'`), "a&amp;b&lt;c&gt;&quot;&#39;");
});

test("safeHttpHref rejects non-http schemes", () => {
  assert.equal(safeHttpHref("javascript:alert(1)"), null);
  assert.equal(safeHttpHref("https://example.com/path"), "https://example.com/path");
});

test("formatInline does not link javascript URLs", () => {
  const html = formatInline("evil javascript:alert(1) here");
  assert.doesNotMatch(html, /<a\s/);
  assert.match(html, /javascript:alert\(1\)/);
});

test("formatInline autolink escapes quotes in href", () => {
  const html = formatInline('see https://example.com/?q=" onclick="alert(1)');
  assert.match(html, /href="https:\/\/example\.com\/\?q=&amp;quot;"/);
  assert.doesNotMatch(html, /href="[^"]*onclick=/);
});

test("formatInline inserts $ patterns literally, not as replacement patterns", () => {
  assert.equal(formatInline("**$&**"), "<strong>$&amp;</strong>");
  assert.equal(formatInline("*cost $' today*"), "<em>cost $&#39; today</em>");
});

test("sanitizeHtml strips scripts, event handlers, and unknown tags", () => {
  const html = sanitizeHtml(
    '<p onclick="alert(1)">hi</p><script>alert(2)</script><img src=x onerror=alert(3)><strong class="evil md-h">ok</strong>',
  );
  assert.doesNotMatch(html, /script|onerror|onclick|alert\(1\)/);
  assert.match(html, /<p>hi<\/p>/);
  assert.match(html, /<strong class="md-h">ok<\/strong>/); // allowlisted class kept, "evil" dropped
});

test("sanitizeHtml neutralizes javascript: hrefs and keeps safe links", () => {
  const html = sanitizeHtml(
    '<a href="javascript:alert(1)" target="_self">bad</a> <a href="https://example.com/?q=&quot;x&quot;" class="evil">good</a>',
  );
  assert.doesNotMatch(html, /<a[^>]*javascript/);
  assert.doesNotMatch(html, /target="_self"|class="evil"/);
  assert.match(html, /<a href="https:\/\/example\.com\/\?q=%22x%22" target="_blank" rel="noopener noreferrer">good<\/a>/);
});

test("sanitizeHtml keeps renderer table markup and escapes stray angle brackets", () => {
  const html = sanitizeHtml('<div class="md-table-wrap" role="region"><table class="md-table"><tbody><tr><td data-col="0" data-label="A &amp; B">1 < 2</td></tr></tbody></table></div>');
  assert.match(html, /<div class="md-table-wrap">/);
  assert.match(html, /data-label="A &amp; B"/);
  assert.match(html, /1 &lt; 2/);
  assert.doesNotMatch(html, /role=/);
});

test("formatMessageBody fully sanitizes raw HTML in model output", () => {
  const html = formatMessageBody('<script>alert(1)</script> Hello <img src=x onerror=alert(2)> **bold**');
  assert.doesNotMatch(html, /<script|<img|<[^>]*\son\w+=/); // no live tags or handler attrs
  assert.match(html, /Hello/);
  assert.match(html, /<strong>bold<\/strong>/);
});

test("formatInline renders bold, italic, and inline code", () => {
  const html = formatInline("Use **bold**, *italic*, _also_, and `code`.");
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<em>italic<\/em>/);
  assert.match(html, /<em>also<\/em>/);
  assert.match(html, /<code>code<\/code>/);
  assert.doesNotMatch(html, /snake<em>/);
  assert.equal(formatInline("use_snake_case"), "use_snake_case");
});

test("formatPlainBlocks renders ATX headers lists and paragraphs", () => {
  const md = [
    "# Sprint retro",
    "",
    "## Wins",
    "",
    "- Shipped **tables**",
    "- Fixed *phone* cards",
    "",
    "### Next",
    "",
    "1. Watch weather",
    "2. Tune sports",
    "",
    "Line one",
    "Line two",
  ].join("\n");
  const html = formatPlainBlocks(md);
  assert.match(html, /<h1 class="md-h md-h1">Sprint retro<\/h1>/);
  assert.match(html, /<h2 class="md-h md-h2">Wins<\/h2>/);
  assert.match(html, /<h3 class="md-h md-h3">Next<\/h3>/);
  assert.match(html, /<ul class="md-list"><li>Shipped <strong>tables<\/strong><\/li>/);
  assert.match(html, /<em>phone<\/em>/);
  assert.match(html, /<ol class="md-list"><li>Watch weather<\/li><li>Tune sports<\/li><\/ol>/);
  assert.match(html, /<p>Line one<br>Line two<\/p>/);
  assert.doesNotMatch(html, /^# Sprint/m);
});

test("formatMessageBody renders full retrospective-style markdown", () => {
  const md = [
    "# Crypto sprint",
    "",
    "| Niche | Ready |",
    "| --- | --- |",
    "| Weather | **No** |",
    "",
    "```js",
    "const x = 1;",
    "```",
    "",
    "See `sim_state.json`.",
  ].join("\n");
  const html = formatMessageBody(md);
  assert.match(html, /<h1 class="md-h md-h1">Crypto sprint<\/h1>/);
  assert.match(html, /class="md-table-wrap"/);
  assert.match(html, /<div class="md-table-wrap">/);
  assert.match(html, /<strong>No<\/strong>/);
  assert.match(html, /<pre class="code"><code>const x = 1;<\/code><\/pre>/);
  assert.doesNotMatch(html, /```js/);
  assert.match(html, /<code>sim_state\.json<\/code>/);
});
