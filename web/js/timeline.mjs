/**
 * T3-style work log: compact thinking + tool / plan / subagent rows.
 *
 * Defaults match T3 Code MessagesTimeline / WorkLog:
 * - Thinking is a short preview; full text only when expanded
 * - Tools are one-line rows; args/results only when expanded
 * - While working, show the latest live tool (+ prior tools as one group)
 * - Completed multi-tool turns collapse to a single summary line
 */

import { escapeHtml, formatMessageBody } from "./util.mjs";

const THOUGHT_PREVIEW_MAX = 160;

function toolIcon() {
  return `<span class="work-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg></span>`;
}

function brainIcon() {
  return `<span class="work-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M9.5 2A2.5 2.5 0 0 0 7 4.5v.1A3.5 3.5 0 0 0 4 8v1.1A2.5 2.5 0 0 0 2 11.5V13a4 4 0 0 0 4 4h.1A3.5 3.5 0 0 0 9.5 20h1a.5.5 0 0 0 .5-.5V4.5A2.5 2.5 0 0 0 9.5 2zm5 0A2.5 2.5 0 0 0 12 4.5v15a.5.5 0 0 0 .5.5h1a3.5 3.5 0 0 0 3.4-3H17a4 4 0 0 0 4-4v-1.5A2.5 2.5 0 0 0 19 9.1V8a3.5 3.5 0 0 0-3-.9V4.5A2.5 2.5 0 0 0 14.5 2z"/></svg></span>`;
}

function subagentIcon() {
  return `<span class="work-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M12 2a4 4 0 0 1 4 4v1h1a3 3 0 0 1 3 3v2a3 3 0 0 1-2 2.82V17a3 3 0 0 1-3 3h-6a3 3 0 0 1-3-3v-2.18A3 3 0 0 1 3 10V8a3 3 0 0 1 3-3h1V6a4 4 0 0 1 4-4zm0 2a2 2 0 0 0-2 2v1h4V6a2 2 0 0 0-2-2z"/></svg></span>`;
}

function chevronIcon() {
  return `<span class="work-chevron" aria-hidden="true"><svg viewBox="0 0 24 24" width="12" height="12"><path fill="currentColor" d="M9 6l6 6-6 6"/></svg></span>`;
}

/** @param {Record<string, unknown>} message */
export function isMessageComplete(message) {
  const pres = message?.presentation;
  if (pres && typeof pres === "object" && typeof pres.complete === "boolean") {
    return pres.complete;
  }
  return message?.status !== "working";
}

/**
 * Cursor for incremental polls — rewind before the oldest incomplete id so
 * in-place timeline / body updates are re-fetched.
 * @param {ReadonlyArray<{ id?: number|string, status?: string, presentation?: { complete?: boolean } }>} messages
 */
export function messagesPollAfter(messages) {
  let after = 0;
  let incompleteFloor = null;
  for (const message of messages || []) {
    const id = Number(message?.id) || 0;
    if (id > after) after = id;
    if (!isMessageComplete(message) && id > 0) {
      const floor = id - 1;
      if (incompleteFloor == null || floor < incompleteFloor) incompleteFloor = floor;
    }
  }
  return incompleteFloor != null ? Math.max(0, incompleteFloor) : after;
}

/** Flatten markdown-ish thought into a single muted preview line (T3 liveThoughtLine). */
export function thoughtPreview(text, max = THOUGHT_PREVIEW_MAX) {
  const flat = String(text || "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+\.)[ \t]+/gm, "")
    .replace(/`+|\*\*|~~/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return "";
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max).replace(/\s+\S*$/, "").trimEnd()}…`;
}

function itemTitle(item) {
  return String(item?.title || item?.name || item?.kind || "tool").trim() || "tool";
}

function isDoneStatus(status) {
  return status === "done" || status === "completed";
}

function toolBucket(title) {
  if (/^(read|view|cat|open|get|fetch|list)\b/i.test(title)) return "read";
  if (/^(edit|write|strreplace|apply|create|update|delete|remove|patch)\b/i.test(title)) return "edit";
  if (/^(shell|bash|run|terminal|exec|npm|pnpm|yarn|cargo|make|git)\b/i.test(title)) return "command";
  if (/^(search|grep|find|glob|web)\b/i.test(title)) return "search";
  if (/subagent/i.test(title)) return "other";
  return "other";
}

/** One-sentence group label, T3 summarizeToolGroup style (simplified for PA titles). */
export function summarizeTools(tools) {
  const list = (tools || []).filter(Boolean);
  if (!list.length) return "";
  if (list.length === 1) return itemTitle(list[0]);

  const counts = { read: 0, edit: 0, command: 0, search: 0, other: 0 };
  for (const item of list) counts[toolBucket(itemTitle(item))] += 1;

  const clauses = [];
  if (counts.read) {
    clauses.push({
      bucket: "read",
      label: counts.read === 1 ? "Read 1 file" : `Read ${counts.read} files`,
    });
  }
  if (counts.edit) {
    clauses.push({
      bucket: "edit",
      label: counts.edit === 1 ? "Edited 1 file" : `Edited ${counts.edit} files`,
    });
  }
  if (counts.command) {
    clauses.push({
      bucket: "command",
      label: counts.command === 1 ? "Ran 1 command" : `Ran ${counts.command} commands`,
    });
  }
  if (counts.search) {
    clauses.push({
      bucket: "search",
      label: counts.search === 1 ? "Searched once" : `Searched ${counts.search} times`,
    });
  }
  if (counts.other) {
    clauses.push({
      bucket: "other",
      label: counts.other === 1 ? "Performed 1 other action" : `Performed ${counts.other} other actions`,
    });
  }

  const top = clauses.slice(0, 2);
  if (clauses.length > 2) {
    const shown = new Set(top.map((c) => c.bucket));
    let remaining = 0;
    for (const [bucket, n] of Object.entries(counts)) {
      if (!shown.has(bucket)) remaining += n;
    }
    if (remaining > 0) {
      top.push({
        bucket: "other",
        label: remaining === 1 ? "performed 1 other action" : `performed ${remaining} other actions`,
      });
    }
  }

  if (!top.length) return `${list.length} actions`;
  return top
    .map((c, i) => (i === 0 ? c.label : c.label.charAt(0).toLowerCase() + c.label.slice(1)))
    .join(" and ");
}

function collectWorkItems(message) {
  const items = Array.isArray(message?.timeline) ? message.timeline : [];
  const work = [];
  for (const item of items) {
    if (!item) continue;
    if (item.kind === "subagent") {
      work.push(item);
      continue;
    }
    if (item.kind !== "tool") continue;
    if (item.title === "createPlan") continue;
    work.push(item);
  }
  if (work.length) return work;

  const steps = message?.presentation?.steps || [];
  for (const step of steps) {
    if (!step) continue;
    const kind = step.kind || "tool";
    if (kind === "plan") continue;
    work.push({
      kind: kind === "subagent" ? "subagent" : "tool",
      title: step.title || kind || "step",
      detail: step.detail,
      status: step.status || "done",
    });
  }
  return work;
}

function toolDetail(item) {
  const detail = item?.detail;
  if (detail == null || detail === "") return "";
  return String(detail).slice(0, 2000);
}

function workRowHtml(item, { live = false } = {}) {
  const title = itemTitle(item);
  const status = isDoneStatus(item.status) ? "done" : "running";
  // Only the live tip animates (T3). Prior/running-but-not-tip rows stay static.
  const titleClass = live ? "live-shine" : "";
  const isSub = item.kind === "subagent";
  const icon = isSub ? subagentIcon() : toolIcon();
  const rowClass = `work-row ${isSub ? "subagent " : ""}${status}${live ? " live" : ""}`;
  const detail = toolDetail(item);
  const meta = !detail && (item.progress || item.detail)
    ? String(item.progress || item.detail).slice(0, 120)
    : "";

  if (!detail) {
    return (
      `<div class="${rowClass}">` +
        `${icon}` +
        `<span class="work-row-title${titleClass ? ` ${titleClass}` : ""}">${escapeHtml(title)}</span>` +
        (meta ? `<span class="work-row-meta">${escapeHtml(meta)}</span>` : "") +
      `</div>`
    );
  }

  return (
    `<details class="work-tool ${status}${live ? " live" : ""}">` +
      `<summary class="${rowClass}">` +
        `${icon}` +
        `<span class="work-row-title${titleClass ? ` ${titleClass}` : ""}">${escapeHtml(title)}</span>` +
        `${chevronIcon()}` +
      `</summary>` +
      `<pre class="work-detail">${escapeHtml(detail)}</pre>` +
    `</details>`
  );
}

function toolsBlockHtml(tools, { working = false } = {}) {
  if (!tools.length) return "";

  if (working) {
    const active = tools.filter((t) => !isDoneStatus(t.status));
    const live = active.length ? active[active.length - 1] : null;
    const prior = live ? tools.filter((t) => t !== live) : tools.filter((t) => isDoneStatus(t.status));
    const parts = [];

    if (prior.length === 1) {
      parts.push(workRowHtml(prior[0]));
    } else if (prior.length > 1) {
      const summary = summarizeTools(prior);
      parts.push(
        `<details class="work-group">` +
          `<summary class="work-group-summary">` +
            `${toolIcon()}` +
            `<span class="work-group-label">${escapeHtml(summary)}</span>` +
            `${chevronIcon()}` +
          `</summary>` +
          `<div class="work-log-inner">${prior.map((t) => workRowHtml(t)).join("")}</div>` +
        `</details>`,
      );
    }

    if (live) parts.push(workRowHtml(live, { live: true }));
    else if (!prior.length && tools.length) {
      parts.push(workRowHtml(tools[tools.length - 1], { live: true }));
    }
    return parts.join("");
  }

  if (tools.length === 1) return workRowHtml(tools[0]);

  const summary = summarizeTools(tools);
  return (
    `<details class="work-group">` +
      `<summary class="work-group-summary">` +
        `${toolIcon()}` +
        `<span class="work-group-label">${escapeHtml(summary)}</span>` +
        `${chevronIcon()}` +
      `</summary>` +
      `<div class="work-log-inner">${tools.map((t) => workRowHtml(t)).join("")}</div>` +
    `</details>`
  );
}

function activityPulse() {
  return `<span class="activity-pulse" aria-hidden="true"></span>`;
}

function hasStreamingAnswer(message) {
  const body = String(message?.body || message?.presentation?.answer || "").trim();
  if (!body) return false;
  return body !== "Working…" && body !== "Done.";
}

function thinkingHtml(thought, { live = false } = {}) {
  if (!thought) return "";
  const preview = thoughtPreview(thought) || (live ? "Thinking" : "Thought");
  return (
    `<details class="work-thinking${live ? " live" : ""}">` +
      `<summary>` +
        `${brainIcon()}` +
        (live ? activityPulse() : "") +
        `<span class="work-thinking-preview">${escapeHtml(preview)}</span>` +
        `${chevronIcon()}` +
      `</summary>` +
      `<div class="prose work-detail">${formatMessageBody(thought)}</div>` +
    `</details>`
  );
}

/** Elapsed label for the Working-for timer (T3 WorkingTimelineRow). */
export function formatWorkingElapsed(ms) {
  const sec = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
  if (sec < 60) return `${sec}s`;
  const minutes = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${minutes}m ${rem}s` : `${minutes}m`;
}

/**
 * Explicit turn footer: "Working for Xs" while live, terminal label when finished.
 * Motion alone is not enough — this is the readable status cue.
 */
export function turnStatusHtml(message, { elapsedMs = 0 } = {}) {
  if (!isMessageComplete(message)) {
    const elapsed = formatWorkingElapsed(elapsedMs);
    return (
      `<div class="turn-status working" role="status" aria-live="polite">` +
        `<i class="spin" aria-hidden="true"></i>` +
        `<span>Working for <span class="turn-status-elapsed" data-working-timer>${escapeHtml(elapsed)}</span></span>` +
      `</div>`
    );
  }
  const status = String(message?.status || "done");
  const label =
    status === "cancelled" || status === "timed_out"
      ? "Stopped"
      : status === "failed"
        ? "Failed"
        : "Done";
  const kind = label === "Done" ? "done" : label === "Failed" ? "failed" : "stopped";
  return (
    `<div class="turn-status ${kind}" role="status">` +
      (kind === "done"
        ? `<span class="turn-status-check" aria-hidden="true">` +
          `<svg viewBox="0 0 24 24" width="12" height="12"><path fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>` +
          `</span>`
        : "") +
      `<span>${label}</span>` +
    `</div>`
  );
}

export function timelineHtml(message) {
  const items = Array.isArray(message?.timeline) ? message.timeline : [];
  const thought = message?.thought || "";
  // Prefer presentation.complete over raw status so finished turns never keep live UI.
  const working = !isMessageComplete(message);
  const streamingAnswer = hasStreamingAnswer(message);
  // T3: drop Thinking once the reply is streaming or the turn ended.
  const thinkingLive = working && !streamingAnswer;
  const tools = collectWorkItems(message);
  const parts = [];

  if (
    thinkingLive
    && !thought
    && !tools.length
    && !items.some((i) => i?.kind === "plan" && i.text)
  ) {
    parts.push(
      `<div class="work-live" role="status">` +
        `${brainIcon()}` +
        `${activityPulse()}` +
        `<span class="work-live-label">Thinking</span>` +
      `</div>`,
    );
  }

  if (thought) parts.push(thinkingHtml(thought, { live: thinkingLive }));

  const planItems = items.filter((item) => item && item.kind === "plan" && item.text);
  for (const item of planItems) {
    parts.push(
      `<details class="work-plan">` +
        `<summary>` +
          `${toolIcon()}` +
          `<span>Plan</span>` +
          `${chevronIcon()}` +
        `</summary>` +
        `<div class="prose work-detail">${formatMessageBody(String(item.text))}</div>` +
      `</details>`,
    );
  }

  const toolsHtml = toolsBlockHtml(tools, { working });
  if (toolsHtml) {
    parts.push(`<div class="work-log" aria-label="Tool calls">${toolsHtml}</div>`);
  }

  return parts.join("");
}
