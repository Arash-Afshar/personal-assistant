export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Return normalized http(s) URL or null when the value is not a safe external link. */
export function safeHttpHref(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.href;
}

/** Safe `src` for composer attachment previews (local blob/data or http(s)). */
export function safePreviewSrc(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol === "http:"
    || parsed.protocol === "https:"
    || parsed.protocol === "blob:"
    || parsed.protocol === "data:"
  ) {
    return trimmed;
  }
  return null;
}

export function when(ts) {
  if (!ts) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export function formatUSD(value) {
  if (value == null || Number.isNaN(Number(value))) return "—";
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Number(value));
}

export function formatInline(text) {
  let html = escapeHtml(text || "");
  // Replacer functions (not "$1" strings) so captured text containing $& / $' /
  // $` / $1 is inserted literally, never expanded as a replacement pattern.
  html = html.replace(/`([^`\n]+)`/g, (_m, c) => `<code>${c}</code>`);
  html = html.replace(/\*\*([^*]+)\*\*/g, (_m, c) => `<strong>${c}</strong>`);
  html = html.replace(/__([^_]+)__/g, (_m, c) => `<strong>${c}</strong>`);
  // Italic after bold so ** is not eaten; avoid snake_case / URL underscores.
  html = html.replace(/\*([^*\n]+)\*/g, (_m, c) => `<em>${c}</em>`);
  html = html.replace(/(?<![A-Za-z0-9])_([^_\n]+)_(?![A-Za-z0-9])/g, (_m, c) => `<em>${c}</em>`);
  html = html.replace(
    /((?:https?:\/\/|www\.)[^\s<"']+|(?:youtu\.be|amazon\.[a-z.]+|github\.com)\/[^\s<"']+)/gi,
    (url) => {
      const hrefRaw = url.replaceAll("&amp;", "&");
      const safe = safeHttpHref(hrefRaw);
      if (!safe) return url;
      return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${url}</a>`;
    },
  );
  return html;
}

/** Split a GFM table row into cells (handles leading/trailing pipes). */
export function splitTableRow(line) {
  const trimmed = String(line || "").trim().replace(/^\|/, "").replace(/\|$/, "");
  if (!trimmed) return [];
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line) {
  const cells = splitTableRow(line);
  if (!cells.length) return false;
  return cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isTableRow(line) {
  const t = String(line || "").trim();
  return t.includes("|") && !/^```/.test(t);
}

function matchAtxHeader(line) {
  const m = String(line || "").match(/^(#{1,3})\s+(.+?)\s*#*\s*$/);
  if (!m) return null;
  return { level: m[1].length, text: m[2] };
}

function matchUnorderedItem(line) {
  const m = String(line || "").match(/^[-*+]\s+(.+)$/);
  return m ? m[1] : null;
}

function matchOrderedItem(line) {
  const m = String(line || "").match(/^\d+\.\s+(.+)$/);
  return m ? m[1] : null;
}

function isBlockStart(line, next) {
  if (!String(line || "").trim()) return true;
  if (matchAtxHeader(line)) return true;
  if (matchUnorderedItem(line) != null) return true;
  if (matchOrderedItem(line) != null) return true;
  if (isTableRow(line) && next != null && isTableSeparator(next)) return true;
  return false;
}

function renderMarkdownTable(headerLine, bodyLines) {
  const headers = splitTableRow(headerLine);
  if (!headers.length) return formatInline([headerLine, ...bodyLines].join("\n"));

  const head = headers
    .map((cell, i) => `<th scope="col" data-col="${i}">${formatInline(cell)}</th>`)
    .join("");

  const body = bodyLines
    .map((line) => {
      const cells = splitTableRow(line);
      while (cells.length < headers.length) cells.push("");
      const tds = headers
        .map((_, i) => {
          const label = headers[i] || "";
          return `<td data-label="${escapeHtml(label)}">${formatInline(cells[i] || "")}</td>`;
        })
        .join("");
      return `<tr>${tds}</tr>`;
    })
    .join("");

  return (
    `<div class="md-table-wrap" role="region" aria-label="Table" tabindex="0">` +
    `<table class="md-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>` +
    `</div>`
  );
}

function renderParagraph(lines) {
  const inline = formatInline(lines.join("\n")).replaceAll("\n", "<br>");
  return `<p>${inline}</p>`;
}

/** Format plain (non-fenced) markdown: headers, lists, tables, paragraphs. */
export function formatPlainBlocks(text) {
  const lines = String(text || "").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!String(line).trim()) {
      i += 1;
      continue;
    }

    const header = matchAtxHeader(line);
    if (header) {
      out.push(`<h${header.level} class="md-h md-h${header.level}">${formatInline(header.text)}</h${header.level}>`);
      i += 1;
      continue;
    }

    const next = lines[i + 1];
    if (isTableRow(line) && next != null && isTableSeparator(next)) {
      const headerLine = line;
      i += 2;
      const body = [];
      while (i < lines.length && isTableRow(lines[i]) && !isTableSeparator(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      out.push(renderMarkdownTable(headerLine, body));
      continue;
    }

    const ulItem = matchUnorderedItem(line);
    if (ulItem != null) {
      const items = [];
      while (i < lines.length) {
        const item = matchUnorderedItem(lines[i]);
        if (item == null) break;
        items.push(`<li>${formatInline(item)}</li>`);
        i += 1;
      }
      out.push(`<ul class="md-list">${items.join("")}</ul>`);
      continue;
    }

    const olItem = matchOrderedItem(line);
    if (olItem != null) {
      const items = [];
      while (i < lines.length) {
        const item = matchOrderedItem(lines[i]);
        if (item == null) break;
        items.push(`<li>${formatInline(item)}</li>`);
        i += 1;
      }
      out.push(`<ol class="md-list">${items.join("")}</ol>`);
      continue;
    }

    const para = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (!String(cur).trim()) break;
      if (isBlockStart(cur, lines[i + 1])) break;
      para.push(cur);
      i += 1;
    }
    if (para.length) out.push(renderParagraph(para));
  }
  return out.join("");
}

function fenceCodeHtml(rawFenceBody) {
  let code = String(rawFenceBody || "");
  // Drop an optional language tag on the first line (```js\n...).
  const langStrip = code.match(/^[a-zA-Z0-9_+-]+\r?\n([\s\S]*)$/);
  if (langStrip) code = langStrip[1];
  code = code.replace(/^\n+/, "").replace(/\n+$/, "");
  return `<pre class="code"><code>${escapeHtml(code)}</code></pre>`;
}

/**
 * Allowlist HTML sanitizer — defense in depth over the escape-first renderer.
 * Only tags/attributes the markdown renderer itself emits survive; any other
 * tag is dropped (inner text is kept), any other attribute is stripped, and
 * `href` values are re-validated through safeHttpHref. Text runs are passed
 * through with stray raw `<`/`>` escaped, so markup can never be smuggled in.
 */
const SANITIZE_ALLOWED_TAGS = new Set([
  "h1", "h2", "h3", "p", "ul", "ol", "li", "table", "thead", "tbody", "tr",
  "th", "td", "pre", "code", "strong", "em", "a", "br", "div",
]);
const SANITIZE_ALLOWED_CLASSES = new Set([
  "md-h", "md-h1", "md-h2", "md-h3", "md-list", "md-table-wrap", "md-table", "code",
]);

function decodeHtmlEntities(value) {
  return String(value)
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function parseTagAttrs(attrText) {
  const attrs = new Map();
  const re = /([^\s=\/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(attrText))) {
    attrs.set(m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

function sanitizeOpenTag(name, attrText) {
  const attrs = parseTagAttrs(attrText);
  let out = `<${name}`;
  if (attrs.has("class")) {
    const kept = decodeHtmlEntities(attrs.get("class"))
      .split(/\s+/).filter((c) => SANITIZE_ALLOWED_CLASSES.has(c));
    if (kept.length) out += ` class="${kept.join(" ")}"`;
  }
  if (name === "a") {
    const href = attrs.has("href") ? safeHttpHref(decodeHtmlEntities(attrs.get("href"))) : null;
    if (!href) return null; // drop the tag, keep its text
    out += ` href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"`;
  }
  if (name === "th" && attrs.get("scope") === "col") out += ' scope="col"';
  if (name === "td") {
    if (/^\d+$/.test(attrs.get("data-col") || "")) out += ` data-col="${attrs.get("data-col")}"`;
    if (attrs.has("data-label")) out += ` data-label="${escapeHtml(decodeHtmlEntities(attrs.get("data-label")))}"`;
  }
  return `${out}>`;
}

export function sanitizeHtml(html) {
  const src = String(html ?? "").replace(/<!--[\s\S]*?-->|<!doctype[^>]*>|<\?[^>]*\?>/gi, "");
  const out = [];
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^\s=\/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>/g;
  let last = 0;
  let m;
  while ((m = tagRe.exec(src))) {
    const text = src.slice(last, m.index);
    if (text) out.push(text.replace(/</g, "&lt;").replace(/>/g, "&gt;"));
    last = m.index + m[0].length;
    const closing = m[0].startsWith("</");
    const name = m[1].toLowerCase();
    if (!SANITIZE_ALLOWED_TAGS.has(name)) continue;
    if (closing) {
      if (name !== "br") out.push(`</${name}>`);
      continue;
    }
    if (name === "br") {
      out.push("<br>");
      continue;
    }
    const tag = sanitizeOpenTag(name, m[2] || "");
    if (tag) out.push(tag);
  }
  const tail = src.slice(last);
  if (tail) out.push(tail.replace(/</g, "&lt;").replace(/>/g, "&gt;"));
  return out.join("");
}

export function formatMessageBody(text) {
  const raw = String(text || "");
  const chunks = [];
  const fence = /```([\s\S]*?)```/g;
  let last = 0;
  let match;
  while ((match = fence.exec(raw))) {
    chunks.push(formatPlainBlocks(raw.slice(last, match.index)));
    chunks.push(fenceCodeHtml(match[1]));
    last = match.index + match[0].length;
  }
  chunks.push(formatPlainBlocks(raw.slice(last)));
  // Final allowlist pass: renderer output is already escaped, but never let
  // unrecognized markup survive into innerHTML.
  return sanitizeHtml(chunks.join(""));
}
