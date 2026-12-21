/**
 * Chat: composer, message list, SSE + poll fallback, T3-style work log,
 * hidden "Open agent session" escape hatch.
 */

import { api, getToken } from "./api.mjs";
import {
  formatWorkingElapsed,
  isMessageComplete,
  messagesPollAfter,
  timelineHtml,
  turnStatusHtml,
} from "./timeline.mjs";
import { escapeHtml, formatMessageBody, safeHttpHref, safePreviewSrc } from "./util.mjs";

const LONG_PRESS_MS = 550;
const RECONNECT_MS = 1200;
const RECONNECT_MAX_MS = 8000;

export { formatWorkingElapsed, isMessageComplete, messagesPollAfter, turnStatusHtml };

/** Earliest incomplete agent message timestamp — keeps Working-for timers stable across reopen. */
export function earliestWorkingStartedAt(messages) {
  let earliest = null;
  for (const message of messages || []) {
    if (isMessageComplete(message)) continue;
    const t = Date.parse(message?.ts || "");
    if (!Number.isFinite(t)) continue;
    if (earliest == null || t < earliest) earliest = t;
  }
  return earliest;
}

function timelineFingerprint(message) {
  const steps = message?.timeline ?? message?.presentation?.steps;
  if (!Array.isArray(steps) || !steps.length) return "";
  return JSON.stringify(steps);
}

function filesFingerprint(message) {
  const files = message?.files ?? message?.meta?.files;
  if (!Array.isArray(files) || !files.length) return "";
  return JSON.stringify(files.map((f) => f?.id || f?.url || f?.name));
}

function messageSame(a, b) {
  return (
    a.body === b.body
    && a.status === b.status
    && a.ts === b.ts
    && a.thought === b.thought
    && a.presentation?.complete === b.presentation?.complete
    && a.presentation?.answer === b.presentation?.answer
    && timelineFingerprint(a) === timelineFingerprint(b)
    && filesFingerprint(a) === filesFingerprint(b)
  );
}

export function mergeMessages(existing, incoming) {
  const messages = [...(existing || [])];
  let changed = false;
  if (!incoming?.length) return { messages, changed };

  const seen = new Set(messages.map((m) => String(m.id)));
  for (const msg of incoming) {
    if (msg?.id == null) continue;
    const id = String(msg.id);
    if (!seen.has(id)) {
      messages.push(msg);
      seen.add(id);
      changed = true;
      continue;
    }
    const idx = messages.findIndex((m) => String(m.id) === id);
    if (idx < 0) continue;
    const next = { ...messages[idx], ...msg };
    if (messageSame(messages[idx], next)) continue;
    messages[idx] = next;
    changed = true;
  }
  messages.sort((a, b) => Number(a.id) - Number(b.id));
  return { messages, changed };
}

export function messagesHtml(messages, { elapsedMs = 0 } = {}) {
  if (!messages?.length) {
    return `<div class="chat-empty">Say something to start.</div>`;
  }
  return messages.map((msg) => {
    const direction = String(msg.direction || msg.role || "").toLowerCase();
    const isUser = direction === "user" || direction === "human";
    if (isUser) {
      const body = formatMessageBody(msg.body ?? msg.text ?? msg.content ?? "");
      return `<div class="msg msg-user" data-msg-id="${escapeHtml(msg.id)}"><div class="bubble">${body}</div></div>`;
    }

    const complete = isMessageComplete(msg);
    const answer = complete
      ? ((msg.presentation && msg.presentation.answer) || msg.body || "")
      : (msg.body || "");
    const activity = timelineHtml(msg);
    const filesHtml = messageFilesHtml(msg);
    const showAnswer = Boolean(answer && answer !== "Working…" && answer !== "Done.");
    // Keep a lone "Done." when there's no richer answer yet.
    const answerHtml = showAnswer
      ? `<div class="prose msg-answer">${formatMessageBody(answer)}</div>`
      : (complete && answer === "Done." && !activity && !filesHtml
        ? `<div class="prose msg-answer">${formatMessageBody(answer)}</div>`
        : "");
    const status = turnStatusHtml(msg, { elapsedMs: complete ? 0 : elapsedMs });
    return (
      `<div class="msg msg-agent${complete ? " complete" : " live"}" data-msg-id="${escapeHtml(msg.id)}">` +
        `<div class="bubble msg-assistant">` +
          activity +
          answerHtml +
          filesHtml +
          status +
        `</div>` +
      `</div>`
    );
  }).join("");
}

export function workingHtml(busy, messages = [], { elapsedMs = 0 } = {}) {
  // Prefer in-message turn status while an agent row is already streaming.
  const hasLiveAgent = (messages || []).some((m) => !isMessageComplete(m));
  if (!busy || hasLiveAgent) return "";
  const elapsed = formatWorkingElapsed(elapsedMs);
  return (
    `<div class="working-line" data-working role="status" aria-live="polite">` +
    `<i class="spin" aria-hidden="true"></i>` +
    `<span class="working-label">Working for <span data-working-timer>${escapeHtml(elapsed)}</span></span>` +
    `</div>`
  );
}

function micIcon() {
  return `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v5a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"/></svg>`;
}

function checkIcon() {
  return `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>`;
}

function xIcon() {
  return `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/></svg>`;
}

function stopIcon() {
  return `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false"><rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/></svg>`;
}

function paperclipIcon() {
  return `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M21.44 11.05l-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 0 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 1 1-2.12-2.12l7.78-7.78"/></svg>`;
}

function fileChipIcon() {
  return `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M14 2v6h6"/></svg>`;
}

function downloadIcon() {
  return `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 3v12m0 0l-4-4m4 4l4-4M5 21h14"/></svg>`;
}

function formatBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Download chips for agent-delivered files (`meta.files` / `files`). */
export function messageFilesHtml(message) {
  const files = message?.files ?? message?.meta?.files;
  if (!Array.isArray(files) || !files.length) return "";
  const chips = files.map((item) => {
    const name = escapeHtml(item.name || "file");
    const url = escapeHtml(safeHttpHref(item.url) || "#");
    const size = item.bytes != null ? ` · ${escapeHtml(formatBytes(item.bytes))}` : "";
    const download = item.name ? ` download="${escapeHtml(item.name)}"` : " download";
    const mime = item.mime ? ` data-mime="${escapeHtml(item.mime)}"` : "";
    return (
      `<a class="msg-file-chip" href="${url}"${download}${mime}>` +
        `<span class="msg-file-icon" aria-hidden="true">${fileChipIcon()}</span>` +
        `<span class="msg-file-label">${name}${size}</span>` +
        `<span class="msg-file-dl" aria-hidden="true">${downloadIcon()}</span>` +
      `</a>`
    );
  });
  return `<div class="msg-files" aria-label="Downloads">${chips.join("")}</div>`;
}

function waveformBars() {
  return `<span class="voice-wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>`;
}

function attachmentStripHtml(attachments = []) {
  if (!attachments?.length) return "";
  const chips = attachments.map((item) => {
    const id = escapeHtml(item.id);
    const name = escapeHtml(item.name || "file");
    const kind = String(item.kind || "file");
    if (kind === "image" && item.previewUrl) {
      return (
        `<div class="composer-attach-chip" data-attach-id="${id}">` +
          `<img class="composer-attach-thumb" data-attach="${id}" src="${escapeHtml(safePreviewSrc(item.previewUrl) || "")}" alt="">` +
          `<button type="button" class="composer-attach-remove" data-remove-attach="${id}" aria-label="Remove ${name}">${xIcon()}</button>` +
        `</div>`
      );
    }
    const label = kind === "video" ? `Video · ${name}` : name;
    return (
      `<div class="composer-attach-chip file" data-attach-id="${id}">` +
        `<span class="composer-attach-file-icon" aria-hidden="true">${fileChipIcon()}</span>` +
        `<span class="composer-attach-name">${escapeHtml(label)}</span>` +
        `<button type="button" class="composer-attach-remove" data-remove-attach="${id}" aria-label="Remove ${name}">${xIcon()}</button>` +
      `</div>`
    );
  }).join("");
  return `<div class="composer-attach-strip" aria-label="Attachments">${chips}</div>`;
}

/** Listening / transcribing bar — used by chat and plugins that speak into a chat. */
export function voiceListeningHtml({
  transcribing = false,
  showAttach = true,
  attachments = [],
} = {}) {
  const label = transcribing ? "Transcribing…" : "Listening…";
  return `
    <div class="composer">
      <div class="composer-panel voice">
        ${attachmentStripHtml(attachments)}
        <div class="voice-pill" role="status">
          <span class="voice-dot ${transcribing ? "idle" : ""}" aria-hidden="true"></span>
          ${waveformBars()}
          <span class="voice-label">${label}</span>
          <button class="composer-icon-btn" type="button" data-cancel-voice aria-label="Cancel">${xIcon()}</button>
          ${transcribing
            ? `<span class="composer-spinner" aria-hidden="true"></span>`
            : `${showAttach
                ? `<button class="composer-icon-btn" type="button" data-attach aria-label="Attach">${paperclipIcon()}</button>`
                : ""}
               <button class="send composer-voice-send" type="button" data-mic aria-label="Send voice">${checkIcon()}</button>`}
        </div>
      </div>
    </div>
  `;
}

export function composerHtml({
  draft = "",
  sending = false,
  working = false,
  disabled = false,
  recording = false,
  transcribing = false,
  stopping = false,
  attachments = [],
  /** false when voice_enabled is off or the voice model/deps are not installed. */
  voiceReady = true,
} = {}) {
  const voiceBusy = sending || transcribing;
  if (recording || transcribing) {
    return voiceListeningHtml({ transcribing, attachments });
  }
  // T3: while the run is interruptible, Stop replaces Send.
  const showStop = working || stopping;
  const canSend = !voiceBusy && !disabled && (Boolean(String(draft || "").trim()) || attachments.length > 0);
  const primary = showStop
    ? `<button class="send composer-stop" type="button" data-stop ${stopping || disabled ? "disabled" : ""} aria-label="${stopping ? "Stopping" : "Stop generation"}">${stopping ? "Stopping…" : `${stopIcon()}<span>Stop</span>`}</button>`
    : `<button class="send" type="button" data-send ${canSend ? "" : "disabled"}>Send</button>`;
  return `
    <div class="composer">
      <form class="composer-panel" autocomplete="off" action="#" onsubmit="return false">
        ${attachmentStripHtml(attachments)}
        <textarea
          class="composer-input"
          data-composer
          data-focus-key="composer"
          name="pa_chat_draft"
          rows="2"
          placeholder="Message"
          autocomplete="off"
          autocorrect="on"
          autocapitalize="sentences"
          spellcheck="true"
          inputmode="text"
          enterkeyhint="send"
          data-form-type="other"
          data-lpignore="true"
          data-1p-ignore="true"
          ${voiceBusy || disabled ? "disabled" : ""}
        >${escapeHtml(draft)}</textarea>
        <div class="composer-actions">
          <button class="composer-icon-btn" type="button" data-attach aria-label="Attach" ${voiceBusy || showStop || disabled ? "disabled" : ""}>${paperclipIcon()}</button>
          <button class="composer-icon-btn" type="button" data-mic aria-label="Speak" ${voiceBusy || showStop || disabled || !voiceReady ? "disabled" : ""}>${micIcon()}</button>
          ${primary}
        </div>
      </form>
    </div>
  `;
}

export function busyFromSnapshot(body) {
  if (typeof body?.working === "boolean") return body.working;
  if (body?.session && typeof body.session.turn_state === "string") {
    return body.session.turn_state !== "idle";
  }
  return false;
}

async function fetchSessionSnapshot(sessionId, fetchJson = api) {
  return fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}`);
}

function applySnapshot(body, { onMessages, onSession, setBusy }) {
  if (!body || typeof body !== "object") return 0;
  if (body.session) onSession?.(body.session);
  if (Array.isArray(body.messages) && body.messages.length) onMessages?.(body.messages);
  setBusy(busyFromSnapshot(body), { force: true });
  const seq = Number(body.eventSeq);
  return Number.isFinite(seq) ? seq : 0;
}

/** Extract the `data:` payload from one blank-line-terminated SSE frame. */
export function parseSseFrame(frame) {
  return frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
}

/**
 * Live session feed: snapshot then sequenced SSE over authenticated `fetch`
 * streaming, not `EventSource`. EventSource cannot send
 * `Authorization: Bearer`, so the phone feed depended on an HttpOnly cookie
 * that iOS Home Screen PWAs do not reliably share from Safari/Chrome —
 * snapshot calls (Bearer via localStorage) worked while the live feed
 * looped on Reconnecting…. `fetch` sends the same Bearer token as the rest
 * of the API, and `credentials: "same-origin"` keeps the cookie as a
 * fallback. Reconnect = snapshot + resubscribe; disconnect does not
 * cancel the turn.
 */
/**
 * Live session feed: snapshot then sequenced SSE over authenticated fetch.
 * Reconnect = snapshot + resubscribe. Disconnect does not cancel the turn.
 */
export function createChatLive({
  sessionId,
  onMessages,
  onBusy,
  onSession,
  onError,
  onSync,
  fetchJson = api,
  eventStreamFactory = null,
} = {}) {
  let closed = false;
  let streamAbort = null;
  let reconnectTimer = 0;
  let reconnectMs = RECONNECT_MS;
  let busy = null;
  let eventSeq = 0;
  let sync = "connecting";

  function setBusy(next, { force = false } = {}) {
    const value = Boolean(next);
    if (!force && busy === value) return;
    busy = value;
    onBusy?.(busy);
  }

  function setSync(next) {
    if (sync === next) return;
    sync = next;
    onSync?.(sync);
  }

  function handleEventPayload(payload) {
    if (!payload || typeof payload !== "object") return;
    const type = String(payload.type || payload.event || "").toLowerCase();
    const seq = Number(payload.seq);
    if (Number.isFinite(seq) && seq > eventSeq) eventSeq = seq;

    if (type === "synchronized") {
      markLive();
      return;
    }

    if (type === "resync") {
      void snapshotAndConnect();
      return;
    }

    if (payload.session) onSession?.(payload.session);

    if (payload.session && typeof payload.session.turn_state === "string") {
      setBusy(payload.session.turn_state !== "idle");
    } else if (typeof payload.working === "boolean" || typeof payload.busy === "boolean") {
      setBusy(payload.working === true || payload.busy === true);
    } else if (type === "done" || type === "error" || type === "cancelled" || type === "timed_out" || type === "idle") {
      setBusy(false);
    } else if (type === "started" || type === "thinking" || type === "tool") {
      setBusy(true);
    }

    const msgs = payload.messages || (payload.message ? [payload.message] : null);
    if (msgs?.length) onMessages?.(msgs);

    if ((type === "delta" || type === "message") && payload.body != null && payload.messageId != null && !payload.message) {
      onMessages?.([{
        id: payload.messageId,
        direction: payload.direction || "agent",
        body: payload.body,
        status: payload.working === false ? "done" : "working",
      }]);
    }
  }

  function markLive() {
    reconnectMs = RECONNECT_MS;
    setSync("live");
  }

  function closeStream() {
    if (!streamAbort) return;
    try {
      streamAbort.abort();
    } catch {
      // ignore
    }
    streamAbort = null;
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer) return;
    setSync("connecting");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = 0;
      void snapshotAndConnect();
    }, reconnectMs);
    reconnectMs = Math.min(reconnectMs * 1.6, RECONNECT_MAX_MS);
  }

  function handleFrame(data) {
    try {
      const payload = JSON.parse(data);
      const type = String(payload?.type || payload?.event || "").toLowerCase();
      handleEventPayload(payload);
      if (type !== "resync") markLive();
    } catch {
      // ignore malformed
    }
  }

  async function startSse() {
    if (closed) return;
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/events?after=${encodeURIComponent(eventSeq)}`;
    const controller = new AbortController();
    streamAbort = controller;
    try {
      if (eventStreamFactory) {
        // Injected transport (tests): factory(url, { signal, onFrame, onOpen })
        // must deliver each `data:` payload via onFrame and resolve when the
        // stream ends; aborting `signal` ends it.
        await eventStreamFactory(url, {
          signal: controller.signal,
          onOpen: () => { if (!closed) markLive(); },
          onFrame: handleFrame,
        });
      } else {
        // Real transport: authenticated fetch streaming, frame by frame.
        const token = getToken();
        const headers = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(url, {
          headers,
          credentials: "same-origin",
          signal: controller.signal,
          cache: "no-store",
        });
        if (closed || controller.signal.aborted) return;
        if (!res.ok || !res.body) throw new Error(`events stream failed (${res.status})`);
        markLive();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (closed) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.search(/\r?\n\r?\n/)) >= 0) {
            const frame = buffer.slice(0, idx);
            const sepLen = buffer.slice(idx, idx + 2) === "\r\n" ? 4 : 2;
            buffer = buffer.slice(idx + sepLen);
            const data = parseSseFrame(frame);
            if (data) handleFrame(data);
          }
        }
      }
    } catch (error) {
      if (closed || controller.signal.aborted) return;
      onError?.(error);
    } finally {
      if (streamAbort === controller) streamAbort = null;
    }
    if (!closed) scheduleReconnect();
  }

  async function snapshotAndConnect() {
    if (closed) return;
    setSync(sync === "live" ? "synchronizing" : "connecting");
    try {
      const body = await fetchSessionSnapshot(sessionId, fetchJson);
      if (closed) return;
      eventSeq = applySnapshot(body, { onMessages, onSession, setBusy });
      setSync("synchronizing");
      closeStream();
      void startSse();
    } catch (error) {
      onError?.(error);
      scheduleReconnect();
    }
  }

  void snapshotAndConnect();

  return {
    markBusy() {
      setBusy(true);
    },
    clearBusy() {
      setBusy(false);
    },
    refresh() {
      return snapshotAndConnect();
    },
    close() {
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = 0;
      }
      closeStream();
    },
  };
}

export async function sendMessage(sessionId, text) {
  return api(`/api/sessions/${sessionId}/send`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

export async function cancelSession(sessionId) {
  return api(`/api/sessions/${sessionId}/cancel`, { method: "POST" });
}

export async function fetchAgent(sessionId) {
  return api(`/api/sessions/${sessionId}/agent`);
}

/** Long-press / overflow menu wiring for the agent escape hatch. */
export function bindAgentEscape({ barEl, onOpen }) {
  if (!barEl) return () => {};
  let timer = 0;
  const title = barEl.querySelector("[data-chat-title]");
  const overflow = barEl.querySelector("[data-chat-menu]");

  function clear() {
    if (timer) {
      clearTimeout(timer);
      timer = 0;
    }
  }

  function onPointerDown(event) {
    if (event.button != null && event.button !== 0) return;
    clear();
    timer = setTimeout(() => {
      timer = 0;
      onOpen?.();
    }, LONG_PRESS_MS);
  }

  title?.addEventListener("pointerdown", onPointerDown);
  title?.addEventListener("pointerup", clear);
  title?.addEventListener("pointerleave", clear);
  title?.addEventListener("pointercancel", clear);

  overflow?.addEventListener("click", (event) => {
    event.stopPropagation();
    onOpen?.();
  });

  return () => {
    clear();
    title?.removeEventListener("pointerdown", onPointerDown);
    title?.removeEventListener("pointerup", clear);
    title?.removeEventListener("pointerleave", clear);
    title?.removeEventListener("pointercancel", clear);
  };
}
