import {
  api,
  clearAuth,
  connectionErrorMessage,
  ensureHttpOnlyCookie,
  isAuthFailure,
  isConfigured,
  restoreSessionFromCookie,
  saveAuth,
} from "./api.mjs";
import {
  attachmentUploadInit,
  attachmentUploadUrl,
  attachFilesFromList,
  composeMessageWithAttachments,
  composeVoiceMessage,
  createPendingAttachment,
  mediaFileFromClipboard,
  revokePendingAttachment,
  revokePendingAttachments,
} from "./chat-attach.mjs";
import {
  bindAgentEscape,
  busyFromSnapshot,
  cancelSession,
  composerHtml,
  createChatLive,
  earliestWorkingStartedAt,
  fetchAgent,
  formatWorkingElapsed,
  isMessageComplete,
  mergeMessages,
  messagesHtml,
  sendMessage,
  workingHtml,
} from "./chat.mjs";
import {
  dismissBadgePrompt,
  requestBadgePermission,
  shouldOfferBadgePermission,
  syncAppBadge,
} from "./app-badge.mjs";
import { startTodoReminderWatch } from "./todo-reminders.mjs";
import { closeFilePreview, handleFileChipClick } from "./file-chip.mjs";
import {
  buildFeatureMountContext,
  cachedPluginBadgeCount,
  loadFeaturePlugin,
  mountPluginModule,
  prefetchFeaturePlugins,
  refreshPluginBadgeCount,
  unmountPluginModule,
} from "./feature-plugins.mjs";
import {
  homeTiles,
  pluginById,
  pluginsForOffline,
  isFeaturePlugin,
  loadPlugins,
  projectsForPlugin,
} from "./plugin.mjs";
import { loadMemory, memoryHtml, saveProfile } from "./memory.mjs";
import {
  goBack,
  showChat,
  showHome,
  showPlugin,
  showMemory,
  showProjects,
  showSessions,
} from "./nav.mjs";
import {
  clearOfflineShell,
  isOnline,
  offlineBannerHtml,
  onConnectivityChange,
  registerServiceWorker,
  retryUntil,
} from "./offline.mjs";
import { consumePairTokenFromLocation, resolveCredentials } from "./pairing.mjs";
import { escapeHtml, when } from "./util.mjs";
import {
  audioFileToPayload,
  canRecordLive,
  formatFromMimeOrName,
  VoiceRecorder,
  voiceUploadInit,
  voiceUploadUrl,
} from "./voice.mjs";
import { isNearBottom, patch } from "./dom.mjs";

void registerServiceWorker();

if (navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event?.data;
    if (data?.type === "pa-open-plugin" && data.pluginId) {
      void openPlugin(String(data.pluginId));
    }
  });
}

/** iPhone home-screen / installed PWA — drives safe-area chrome in CSS. */
if (
  window.navigator.standalone === true
  || window.matchMedia("(display-mode: standalone)").matches
  || window.matchMedia("(display-mode: fullscreen)").matches
) {
  document.documentElement.dataset.standalone = "1";
}

/**
 * iOS (esp. standalone) can keep a stale layout/visual viewport after rotate.
 * Nudge height so rem layout and chrome recompute when orientation settles.
 */
function refreshViewportLayout() {
  const root = document.documentElement;
  root.style.height = `${window.innerHeight}px`;
  requestAnimationFrame(() => {
    root.style.height = "";
  });
}

window.addEventListener("orientationchange", () => {
  refreshViewportLayout();
  // Safari often applies the final viewport after the first paint.
  window.setTimeout(refreshViewportLayout, 250);
});

const app = document.querySelector("#app");
const voiceRecorder = new VoiceRecorder();
/** Stick chat transcript to bottom while the user is following the live edge. */
let chatFollowBottom = true;

/** File input lives outside redraws so accept= / handlers stay stable. */
const voiceFileInput = Object.assign(document.createElement("input"), {
  type: "file",
  accept: "audio/*,.m4a,.mp3,.wav,.ogg,.webm,.caf,.aac",
  hidden: true,
  id: "pa-voice-file",
});
document.body.append(voiceFileInput);

/** Attach picker — photos, videos, or any file. Outside redraws like voice. */
const attachFileInput = Object.assign(document.createElement("input"), {
  type: "file",
  accept: "image/*,video/*,*/*",
  multiple: true,
  hidden: true,
  id: "pa-attach-file",
});
document.body.append(attachFileInput);


const state = {
  configured: isConfigured(),
  connecting: false,
  setupPaste: "",
  setupServer: window.location.origin,
  setupToken: "",
  setupPair: null, // { qrSvg, scanUrl, url } from local /api/pair
  setupPairTried: false,
  screen: showHome(),
  plugins: [],
  projects: [],
  sessions: [],
  project: null,
  session: null,
  messages: [],
  draft: "",
  pendingAttachments: [],
  sending: false,
  recording: false,
  transcribing: false,
  /** From /api/health — false when local voice model was skipped at install. */
  voiceEnabled: true,
  /** voiceEnabled && voice-stt CLI + ffmpeg + model installed (transcription works). */
  voiceReady: true,
  creatingSession: false,
  busy: false,
  busyStartedAt: null,
  stopping: false,
  menuOpen: false,
  agentInfo: null,
  agentLoading: false,
  memory: { profile: "", projects: [], digests: [] },
  memoryDraft: "",
  memorySaving: false,
  error: "",
  notice: "",
  offline: !isOnline(),
  bridgeUnreachable: false,
  live: null,
  liveSync: "connecting",
  sidecarDown: false,
  projectSheet: false,
  projectName: "",
  projectCwd: "",
  unbindEscape: null,
  /** Home: offer iOS notification permission so setAppBadge paints. */
  badgePromptVisible: shouldOfferBadgePermission(),
};

let renderQueued = false;
let mountedFeature = "";
/** Cached dynamic imports from /plugin/<id>/… */
const featureMods = Object.create(null);
let featureMountGen = 0;
/** Per-plugin home tile badges from optional shell module hooks. */
let pluginBadgeCounts = Object.create(null);
let busyTickTimer = 0;

function render() {
  if (renderQueued) return;
  renderQueued = true;
  queueMicrotask(() => {
    renderQueued = false;
    draw();
  });
}

function busyElapsedMs() {
  if (!state.busy || !state.busyStartedAt) return 0;
  return Math.max(0, Date.now() - state.busyStartedAt);
}

function stopBusyTick() {
  if (busyTickTimer) {
    clearInterval(busyTickTimer);
    busyTickTimer = 0;
  }
}

function startBusyTick() {
  if (busyTickTimer) return;
  busyTickTimer = setInterval(() => {
    if (!state.busy) {
      stopBusyTick();
      return;
    }
    const label = formatWorkingElapsed(busyElapsedMs());
    for (const el of app.querySelectorAll("[data-working-timer]")) {
      if (el.textContent !== label) el.textContent = label;
    }
  }, 1000);
}

function setBusy(next, { startedAt } = {}) {
  const busy = Boolean(next);
  if (state.busy === busy) {
    if (busy && !state.busyStartedAt) {
      state.busyStartedAt = Number.isFinite(startedAt) ? startedAt : Date.now();
      startBusyTick();
    }
    return false;
  }
  state.busy = busy;
  if (busy) {
    state.busyStartedAt = Number.isFinite(startedAt) ? startedAt : Date.now();
    startBusyTick();
  } else {
    state.busyStartedAt = null;
    state.stopping = false;
    stopBusyTick();
  }
  return true;
}

function setBusyFromMessages(busy, messages = state.messages) {
  const startedAt = busy ? earliestWorkingStartedAt(messages) : undefined;
  return setBusy(busy, { startedAt });
}

function setError(error) {
  state.error = connectionErrorMessage(error);
}

let pingInFlight = false;

async function pingBridge() {
  // Single-flight: resume + `online` + boot can fire together.
  if (pingInFlight) return;
  pingInFlight = true;
  try {
    // Retry before declaring the bridge down: on return from another app
    // iOS fires `online` / visibility before the tailnet link is usable,
    // so one failed probe is not "host is down" — keep showing the cached
    // UI until every attempt fails. Auth failures are not retried.
    const health = await retryUntil(async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        return await api("/api/health", { signal: controller.signal });
      } finally {
        clearTimeout(timeout);
      }
    }, { attempts: 3 });
    state.bridgeUnreachable = false;
    state.sidecarDown = health?.sidecar === false || health?.sidecarDown === true;
    if (typeof health?.voiceEnabled === "boolean") {
      state.voiceEnabled = health.voiceEnabled;
    }
    // Older servers omit voiceReady; fall back to the config flag alone.
    state.voiceReady = typeof health?.voiceReady === "boolean"
      ? health.voiceReady
      : state.voiceEnabled;
  } catch (error) {
    if (isAuthFailure(error)) {
      void clearAuth();
      state.configured = false;
    }
    state.bridgeUnreachable = true;
  } finally {
    pingInFlight = false;
  }
}

function discardVoice(announce = true) {
  if (!state.recording && !voiceRecorder.isRecording) return;
  voiceRecorder.stopDiscarding();
  state.recording = false;
  if (announce && state.session) {
    state.notice = "Recording discarded.";
  }
}

function clearPendingAttachments() {
  revokePendingAttachments(state.pendingAttachments);
  state.pendingAttachments = [];
}

function addPendingAttachments(files) {
  const next = [];
  for (const file of files || []) {
    try {
      next.push(createPendingAttachment(file));
    } catch {
      // skip unreadable picks
    }
  }
  if (!next.length) return false;
  state.pendingAttachments = [...state.pendingAttachments, ...next];
  return true;
}

function removePendingAttachment(id) {
  const key = String(id || "");
  const keep = [];
  for (const item of state.pendingAttachments) {
    if (String(item.id) === key) revokePendingAttachment(item);
    else keep.push(item);
  }
  state.pendingAttachments = keep;
}

function stopLive() {
  discardVoice(false);
  clearPendingAttachments();
  state.live?.close();
  state.live = null;
  state.unbindEscape?.();
  state.unbindEscape = null;
  state.liveSync = "connecting";
  state.menuOpen = false;
  state.agentInfo = null;
  state.recording = false;
  state.transcribing = false;
  state.stopping = false;
  setBusy(false);
}

function applyScreen(next) {
  if (state.screen.name === "chat" && next.name !== "chat") {
    stopLive();
  }
  state.screen = next;
  state.notice = "";
}

function shellPluginApi(pluginId) {
  const id = String(pluginId || "");
  return {
    pluginId: id,
    api,
    getPlugin: () => pluginById(state.plugins, id),
    getProjects: () => state.projects,
    setProjects: (projects) => {
      state.projects = projects;
    },
    refreshProjects,
    openChat: (projectId, sessionId) => openChat(projectId, sessionId, id),
    sendVoicePayload,
    reopenPlugin: () => {
      applyScreen(showPlugin(id));
      render();
    },
  };
}

async function openPlugin(pluginId) {
  if (pluginId === "memory") {
    await openMemory();
    return;
  }
  const plugin = pluginById(homeTiles(state.plugins), pluginId) || pluginById(state.plugins, pluginId);
  if (!plugin) return;

  if (isFeaturePlugin(plugin.id, state.plugins)) {
    applyScreen(showPlugin(plugin.id));
    render();
    return;
  }

  if (plugin.hasUi) {
    applyScreen(showPlugin(plugin.id));
    render();
    return;
  }

  // Non-UI plugins (the built-in PA tile): full project catalog lives here.
  void openProjects();
}

async function getFeatureMod(pluginId) {
  const id = String(pluginId || "");
  const mod = await loadFeaturePlugin(id);
  if (mod) featureMods[id] = mod;
  return mod;
}

function pluginBack() {
  applyScreen(goBack(state.screen));
  render();
}

function unmountFeatures({ stop = false } = {}) {
  const id = mountedFeature;
  if (id && featureMods[id]) {
    unmountPluginModule(featureMods[id], id, { stop });
  }
  mountedFeature = "";
}

function mountFeaturePlugin(pluginId) {
  if (!isFeaturePlugin(pluginId, state.plugins)) return false;
  if (mountedFeature === pluginId) return true;
  void mountFeaturePluginAsync(pluginId);
  return true;
}

async function mountFeaturePluginAsync(pluginId) {
  const gen = ++featureMountGen;
  unmountFeatures();
  mountedFeature = pluginId;

  patch(app, `
    <div class="screen">
      <p class="muted" style="padding:24px">Loading…</p>
    </div>
  `, { stickBottom: false });

  try {
    const mod = await getFeatureMod(pluginId);
    if (
      gen !== featureMountGen
      || state.screen.name !== "plugin"
      || state.screen.pluginId !== pluginId
      || !mod
    ) {
      return;
    }
    const reopenPlugin = () => {
      applyScreen(showPlugin(pluginId));
      render();
    };
    const ctx = buildFeatureMountContext(mod, pluginId, {
      onBack: pluginBack,
      voiceEnabled: state.voiceEnabled,
      reopenPlugin,
      shell: shellPluginApi(pluginId),
    });
    mountPluginModule(mod, pluginId, app, ctx);
  } catch (error) {
    if (gen !== featureMountGen) return;
    mountedFeature = "";
    setError(error);
    patch(app, `
      <div class="screen">
        ${bar("Plugin")}
        <div class="scroll"><p class="empty">${escapeHtml(connectionErrorMessage(error))}</p></div>
      </div>
    `, { stickBottom: false });
  }
}

async function refreshPlugins() {
  try {
    state.plugins = await loadPlugins();
    state.bridgeUnreachable = false;
  } catch (error) {
    if (isAuthFailure(error)) {
      await clearAuth();
      state.configured = false;
      return;
    }
    state.bridgeUnreachable = true;
    // Keep last-known plugin tiles from snapshot. Banner explains the bridge is down.
    if (!state.plugins.length) state.plugins = pluginsForOffline();
    state.error = "";
  }
}

async function refreshHomePluginBadges() {
  pluginBadgeCounts = Object.create(null);
  let appBadgeTotal = 0;
  const shellPlugins = state.plugins.filter((plugin) => isFeaturePlugin(plugin.id, state.plugins));
  await Promise.all(
    shellPlugins.map(async (plugin) => {
      try {
        const mod = await getFeatureMod(plugin.id);
        const count = await refreshPluginBadgeCount(mod);
        if (count > 0) pluginBadgeCounts[plugin.id] = count;
        appBadgeTotal += count;
        if (typeof mod?.shellAfterBadgeRefresh === "function") {
          mod.shellAfterBadgeRefresh();
        }
      } catch {
        const fallback = cachedPluginBadgeCount(featureMods[plugin.id]);
        if (fallback > 0) pluginBadgeCounts[plugin.id] = fallback;
        appBadgeTotal += fallback;
      }
    }),
  );
  void syncAppBadge(appBadgeTotal);
}

function todosPluginId() {
  const hit = state.plugins.find(
    (plugin) => plugin.shellModule && /\/todos\//i.test(String(plugin.shellModule)),
  );
  return hit?.id ?? null;
}

async function refreshHomeData() {
  await refreshPlugins();
  const todosPlugin = todosPluginId();
  if (todosPlugin) startTodoReminderWatch({ api, pluginId: todosPlugin });
  await refreshHomePluginBadges();
}

async function refreshProjects() {
  try {
    const body = await api("/api/projects");
    state.projects = body.projects || body || [];
    if (!Array.isArray(state.projects)) state.projects = [];
    state.bridgeUnreachable = false;
  } catch (error) {
    setError(error);
    state.bridgeUnreachable = true;
  }
}

async function openProjects() {
  applyScreen(showProjects("pa"));
  state.project = null;
  state.sessions = [];
  render();
  await refreshProjects();
  render();
}

async function openSessions(projectId, pluginId = "pa") {
  applyScreen(showSessions(projectId, pluginId || "pa"));
  state.sessions = [];
  state.project = state.projects.find((p) => String(p.id) === String(projectId)) || { id: projectId };
  render();
  try {
    const body = await api(`/api/projects/${projectId}/sessions`);
    if (state.screen.name !== "sessions" || String(state.screen.projectId) !== String(projectId)) return;
    state.sessions = body.sessions || [];
    state.bridgeUnreachable = false;
  } catch (error) {
    setError(error);
  }
  render();
}

function armChatFollow() {
  chatFollowBottom = true;
}

async function openChat(projectId, sessionId, pluginId = null) {
  stopLive();
  applyScreen(showChat(projectId, sessionId, pluginId));
  state.messages = [];
  state.draft = "";
  clearPendingAttachments();
  state.recording = false;
  state.transcribing = false;
  state.stopping = false;
  setBusy(false);
  state.session = { id: sessionId, project_id: projectId };
  if (projectId) {
    state.project =
      state.projects.find((p) => String(p.id) === String(projectId)) || { id: projectId };
  } else {
    state.project = null;
  }
  armChatFollow();
  state.liveSync = "connecting";
  render();
  startLive(sessionId);
  bindEscapeHatch();
}

function startLive(sessionId) {
  state.live?.close();
  state.live = createChatLive({
    sessionId,
    onSync: (sync) => {
      if (state.screen.name !== "chat" || String(state.screen.sessionId) !== String(sessionId)) return;
      if (state.liveSync === sync) return;
      state.liveSync = sync;
      render();
    },
    onMessages: (incoming) => {
      if (state.screen.name !== "chat" || String(state.screen.sessionId) !== String(sessionId)) return;
      const { messages, changed } = mergeMessages(state.messages, incoming);
      if (!changed) return;
      state.messages = messages;
      render();
    },
    onSession: (session) => {
      if (state.screen.name !== "chat" || String(state.screen.sessionId) !== String(sessionId)) return;
      const prevTitle = state.session?.title;
      const prevProject = state.session?.project_id;
      state.session = { ...state.session, ...session };
      const projectId = session?.project_id || null;
      if (projectId && projectId !== prevProject) {
        const found = state.projects.find((p) => String(p.id) === String(projectId));
        if (found) state.project = found;
        // Promote unfiled chat onto the real project once memory attaches it.
        if (!state.screen.projectId || String(state.screen.projectId) !== String(projectId)) {
          state.screen = { ...state.screen, projectId };
        }
        void refreshProjects();
      }
      if (
        (session?.title && session.title !== prevTitle)
        || (projectId && projectId !== prevProject)
      ) {
        render();
      }
    },
    onBusy: (busy) => {
      if (state.screen.name !== "chat" || String(state.screen.sessionId) !== String(sessionId)) return;
      if (!setBusyFromMessages(busy, state.messages)) return;
      render();
    },
    onError: (error) => {
      if (isAuthFailure(error)) {
        void clearAuth();
        state.configured = false;
        render();
        return;
      }
      state.bridgeUnreachable = true;
    },
  });
}

function bindEscapeHatch() {
  state.unbindEscape?.();
  const bar = app.querySelector(".chat-bar");
  state.unbindEscape = bindAgentEscape({
    barEl: bar,
    onOpen: () => {
      state.menuOpen = !state.menuOpen;
      render();
    },
  });
}

function applySendResult(body, text) {
  if (body?.session) {
    state.session = { ...state.session, ...body.session };
  }
  const incoming = [];
  if (body?.userMessage) incoming.push(body.userMessage);
  if (body?.agentMessage) incoming.push(body.agentMessage);
  if (body?.message) incoming.push(body.message);
  if (Array.isArray(body?.messages)) incoming.push(...body.messages);
  if (incoming.length) {
    state.messages = mergeMessages(state.messages, incoming).messages;
  } else if (text) {
    state.messages = mergeMessages(state.messages, [{
      id: `local-${Date.now()}`,
      direction: "user",
      body: text,
    }]).messages;
  }
  if (typeof body?.working === "boolean") setBusyFromMessages(body.working, state.messages);
}

async function uploadPendingAttachments(sessionId, pending) {
  const uploaded = [];
  for (const item of pending || []) {
    const body = await api(
      attachmentUploadUrl(sessionId, item.name),
      attachmentUploadInit(item.file),
    );
    uploaded.push(body);
  }
  return uploaded;
}

async function handleSend() {
  const text = state.draft.trim();
  const pending = [...state.pendingAttachments];
  const sessionId = state.screen.sessionId;
  if ((!text && !pending.length) || !sessionId || state.sending || state.recording || state.transcribing || state.busy) {
    return;
  }
  state.sending = true;
  state.draft = "";
  state.pendingAttachments = [];
  setBusy(true);
  state.live?.markBusy();
  armChatFollow();
  render();
  try {
    const uploaded = pending.length
      ? await uploadPendingAttachments(sessionId, pending)
      : [];
    const composed = composeMessageWithAttachments(text, uploaded);
    if (!composed) throw new Error("Nothing to send.");
    const body = await sendMessage(sessionId, composed);
    revokePendingAttachments(pending);
    applySendResult(body, composed);
    state.bridgeUnreachable = false;
    state.error = "";
  } catch (error) {
    if (Number(error?.status) === 409 && error.body) {
      revokePendingAttachments(pending);
      applySendResult(error.body);
      setBusyFromMessages(busyFromSnapshot(error.body), state.messages);
      state.error = "";
      return;
    }
    state.draft = text;
    // Restore staged files so the user can retry without re-picking.
    state.pendingAttachments = [...pending, ...state.pendingAttachments];
    setBusy(false);
    setError(error);
  } finally {
    state.sending = false;
    armChatFollow();
    render();
  }
}

function chatLooksBusy() {
  if (state.busy || state.stopping) return true;
  return (state.messages || []).some((m) => {
    const direction = String(m?.direction || m?.role || "").toLowerCase();
    if (direction === "user" || direction === "human") return false;
    return !isMessageComplete(m);
  });
}

async function handleStop() {
  const sessionId = state.screen.sessionId;
  // Allow stop whenever the UI looks live — even if busy flag desynced.
  if (!sessionId || state.stopping || !chatLooksBusy()) return;
  state.stopping = true;
  setBusy(true); // keep Stop visible as "Stopping…"
  render();
  try {
    const body = await cancelSession(sessionId);
    if (body?.session) state.session = { ...state.session, ...body.session };
    if (Array.isArray(body?.messages) && body.messages.length) {
      state.messages = mergeMessages(state.messages, body.messages).messages;
    }
    setBusy(false);
    state.live?.clearBusy?.();
    state.bridgeUnreachable = false;
    await refreshChatMessages(sessionId);
  } catch (error) {
    setError(error);
  } finally {
    state.stopping = false;
    render();
  }
}

async function refreshChatMessages(sessionId) {
  try {
    const body = await api(`/api/sessions/${encodeURIComponent(sessionId)}/messages`);
    if (state.screen.name !== "chat" || String(state.screen.sessionId) !== String(sessionId)) return;
    if (body.session) state.session = { ...state.session, ...body.session };
    if (Array.isArray(body.messages)) {
      state.messages = body.messages;
    }
    if (typeof body.working === "boolean") setBusyFromMessages(body.working, state.messages);
    await state.live?.refresh();
  } catch {
    await state.live?.refresh();
  }
}

/**
 * Transcribe via POST /api/sessions/:id/voice, then send one user message
 * that includes the transcript plus any staged draft/attachments.
 */
async function sendVoicePayload({ blob, format }) {
  const sessionId = state.screen.sessionId || state.session?.id;
  if (!sessionId || state.sending || state.transcribing) return;
  if (!blob) throw new Error("Could not read the recording.");
  // Server caps voice uploads at ~110 MB (DefaultBodyLimit); fail fast
  // client-side instead of streaming a huge file only to get a 413.
  if (blob.size > 100 * 1024 * 1024) {
    throw new Error("Voice file is too large — keep recordings under 100 MB.");
  }
  const fmt = format || formatFromMimeOrName(blob.type);
  const pending = [...state.pendingAttachments];
  const draft = state.draft.trim();
  state.sending = true;
  state.transcribing = true;
  state.draft = "";
  state.pendingAttachments = [];
  state.error = "";
  state.notice = "";
  render();
  try {
    const path = voiceUploadUrl(
      `/api/sessions/${encodeURIComponent(sessionId)}/voice`,
      fmt,
    );
    const body = await api(path, voiceUploadInit(blob, fmt));
    const text = String(body.text || "").trim();
    if (!text) throw new Error("No transcription returned.");
    const uploaded = pending.length
      ? await uploadPendingAttachments(sessionId, pending)
      : [];
    const composed = composeVoiceMessage({ transcript: text, draft, uploaded });
    if (!composed) throw new Error("Nothing to send.");
    const sendBody = await sendMessage(sessionId, composed);
    revokePendingAttachments(pending);
    applySendResult(sendBody, composed);
    setBusy(true);
    state.live?.markBusy();
    state.bridgeUnreachable = false;
  } catch (error) {
    if (Number(error?.status) === 409 && error.body) {
      revokePendingAttachments(pending);
      applySendResult(error.body);
      setBusyFromMessages(busyFromSnapshot(error.body), state.messages);
      state.error = "";
      return;
    }
    if (draft && !state.draft) state.draft = draft;
    state.pendingAttachments = [...pending, ...state.pendingAttachments];
    setBusy(false);
    setError(error);
  } finally {
    state.sending = false;
    state.transcribing = false;
    armChatFollow();
    render();
  }
}

async function toggleVoice() {
  if (state.screen.name !== "chat" || !state.session || state.transcribing) return;
  if (!state.voiceEnabled) {
    setError(
      new Error(
        "Voice is disabled. Set voice_enabled = true in ~/.config/pa/config.toml (shell settings mirror this; PA Host is optional).",
      ),
    );
    render();
    return;
  }
  if (!state.voiceReady) {
    setError(
      new Error(
        "Voice is enabled but not installed yet (needs the voice-stt CLI, ffmpeg and the Parakeet model). Run ./scripts/install-voice.sh, or set voice_enabled = false until then. See README.",
      ),
    );
    render();
    return;
  }
  if (state.recording) {
    state.recording = false;
    render();
    let blob = null;
    try {
      blob = await voiceRecorder.stop();
    } catch (error) {
      setError(error);
      render();
      return;
    }
    if (!blob) {
      setError(new Error("Could not read the recording."));
      render();
      return;
    }
    const format = formatFromMimeOrName(blob.type);
    await sendVoicePayload({ blob, format });
    return;
  }
  if (state.sending) return;
  if (state.offline && state.bridgeUnreachable) {
    state.notice = "Voice needs a connection to the bridge.";
    render();
    return;
  }
  if (!canRecordLive()) {
    // Tailscale http://100.x blocks getUserMedia — pick an audio file instead.
    state.error = "";
    state.notice = "Live mic needs HTTPS here — pick a voice memo.";
    voiceFileInput.value = "";
    voiceFileInput.click();
    render();
    return;
  }
  try {
    await voiceRecorder.start();
    state.recording = true;
    state.error = "";
    state.notice = "";
    render();
  } catch (error) {
    voiceRecorder.stopDiscarding();
    state.recording = false;
    const message = error?.name === "NotAllowedError"
      ? "Microphone access is required for voice messages."
      : (error?.message || String(error));
    setError(new Error(message));
    render();
  }
}

async function onVoiceFileChange() {
  const file = voiceFileInput.files?.[0];
  voiceFileInput.value = "";
  if (!file) return;
  const mime = String(file.type || "").toLowerCase();
  const name = String(file.name || "").toLowerCase();
  const looksAudio = mime.startsWith("audio/")
    || /\.(m4a|mp3|wav|ogg|webm|caf|aac|mp4)$/.test(name);
  if (!looksAudio) {
    setError(new Error("That isn’t a voice memo — pick an audio file."));
    render();
    return;
  }
  try {
    const payload = await audioFileToPayload(file);
    await sendVoicePayload(payload);
  } catch (error) {
    setError(error);
    render();
  }
}

voiceFileInput.addEventListener("change", () => {
  void onVoiceFileChange();
});

attachFileInput.addEventListener("change", () => {
  const files = attachFilesFromList(attachFileInput.files);
  attachFileInput.value = "";
  if (!files.length) return;
  if (addPendingAttachments(files)) {
    state.error = "";
    render();
  }
});

async function createSession() {
  const projectId = state.screen.projectId;
  if (!projectId || state.creatingSession) return;
  state.creatingSession = true;
  render();
  try {
    const body = await api(`/api/projects/${projectId}/sessions`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const session = body.session || body;
    await openChat(projectId, session.id, state.screen.pluginId);
  } catch (error) {
    setError(error);
  } finally {
    state.creatingSession = false;
    render();
  }
}

/** Global + — jump straight into a chat under PA; first message may refile. */
async function createUnfiledChat() {
  if (state.creatingSession) return;
  state.creatingSession = true;
  state.error = "";
  unmountFeatures({ stop: false });
  render();
  try {
    const body = await api("/api/sessions", {
      method: "POST",
      body: JSON.stringify({}),
    });
    const session = body.session || body;
    const projectId = session.project_id || null;
    // Session is already on PA (or another project) — refresh so it sorts to the top.
    await refreshProjects();
    await openChat(projectId, session.id, projectId ? "pa" : null);
  } catch (error) {
    setError(error);
  } finally {
    state.creatingSession = false;
    render();
  }
}

function openProjectSheet() {
  state.projectSheet = true;
  state.projectName = "";
  state.projectCwd = "";
  render();
}

function closeProjectSheet() {
  state.projectSheet = false;
  render();
}

async function createProject() {
  const name = state.projectName.trim();
  if (!name) {
    state.error = "Project name is required.";
    render();
    return;
  }
  const cwd = state.projectCwd.trim();
  try {
    const body = await api("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        name,
        cwd: cwd || undefined,
      }),
    });
    const project = body.project || body;
    state.projectSheet = false;
    state.projectName = "";
    state.projectCwd = "";
    state.error = "";
    await refreshProjects();
    if (project?.id) await openSessions(project.id, "pa");
    else render();
  } catch (error) {
    setError(error);
    render();
  }
}

function statusBanner() {
  return offlineBannerHtml(state.offline, state.bridgeUnreachable, {
    sidecarDown: state.sidecarDown,
    sync: state.screen.name === "chat" ? state.liveSync : "",
  });
}

function projectSheetHtml() {
  if (!state.projectSheet) return "";
  return `
    <div class="sheet" role="dialog" aria-label="New project">
      <h2>New project</h2>
      <label class="field">
        <span>Name</span>
        <input type="text" data-project-name data-focus-key="project-name" value="${escapeHtml(state.projectName)}" placeholder="PA, …">
      </label>
      <label class="field">
        <span>Folder (cwd)</span>
        <input type="text" data-project-cwd value="${escapeHtml(state.projectCwd)}" placeholder="/home/…/repos/my-app">
      </label>
      <div class="sheet-actions">
        <button class="ghost" type="button" data-project-cancel>Cancel</button>
        <button class="send" type="button" data-project-save>Create</button>
      </div>
    </div>
  `;
}

async function openMemory() {
  applyScreen(showMemory());
  render();
  try {
    state.memory = await loadMemory();
    state.memoryDraft = state.memory.profile;
    state.bridgeUnreachable = false;
  } catch (error) {
    setError(error);
    state.bridgeUnreachable = true;
  }
  render();
}

async function handleSaveMemory() {
  if (state.memorySaving) return;
  state.memorySaving = true;
  state.notice = "";
  render();
  try {
    await saveProfile(state.memoryDraft);
    state.memory.profile = state.memoryDraft;
    state.notice = "Profile saved.";
    state.bridgeUnreachable = false;
  } catch (error) {
    setError(error);
  } finally {
    state.memorySaving = false;
    render();
  }
}

async function openAgentSession() {
  const sessionId = state.screen.sessionId;
  if (!sessionId) return;
  state.menuOpen = false;
  state.agentLoading = true;
  state.agentInfo = null;
  render();
  try {
    state.agentInfo = await fetchAgent(sessionId);
  } catch (error) {
    setError(error);
  } finally {
    state.agentLoading = false;
    render();
  }
}

async function loadSetupPairQr() {
  if (state.setupPairTried || state.configured) return;
  state.setupPairTried = true;
  try {
    // Only succeeds on true local host (same rules as /pair).
    const res = await fetch("/api/pair", { credentials: "same-origin" });
    if (!res.ok) return;
    const body = await res.json();
    if (body?.qrSvg || body?.scanUrl) {
      state.setupPair = {
        qrSvg: body.qrSvg || "",
        scanUrl: body.scanUrl || "",
        url: body.url || "",
        token: body.token || "",
      };
      render();
    }
  } catch {
    // Phone / remote — use camera scan or paste instead.
  }
}

async function connectWithToken(token) {
  const creds = resolveCredentials({
    paste: state.setupPaste,
    server: state.setupServer,
    token: token || state.setupToken,
    origin: window.location.origin,
  });
  if (!creds.token) {
    state.error = "Scan the host QR, or paste a pairing payload / device token.";
    render();
    return;
  }
  state.connecting = true;
  state.error = "";
  render();
  await saveAuth(creds.token);
  try {
    await api("/api/health");
    state.configured = true;
    state.bridgeUnreachable = false;
    applyScreen(showHome());
    await refreshHomeData();
  } catch (error) {
    await clearAuth();
    state.configured = false;
    setError(error);
  } finally {
    state.connecting = false;
    render();
  }
}

async function connect() {
  await connectWithToken(state.setupToken);
}

async function signOut() {
  stopLive();
  unmountFeatures({ stop: true });
  await clearAuth();
  state.configured = false;
  state.plugins = [];
  pluginBadgeCounts = Object.create(null);
  void syncAppBadge(0);
  applyScreen(showHome());
  render();
}

async function hardRefresh() {
  await clearOfflineShell();
  window.location.reload();
}

function bar(title, { back = true, menu = false, newChat = true } = {}) {
  const projectLabel = state.project?.name || state.project?.title || "";
  return `
    <div class="bar ${menu ? "chat-bar" : ""}">
      ${back ? `<button class="icon" type="button" data-back aria-label="Back">←</button>` : ""}
      ${menu ? `<button class="icon" type="button" data-home aria-label="Home" title="Home">⌂</button>` : ""}
      <h1 data-chat-title>${escapeHtml(title)}${
        menu && projectLabel
          ? ` <span class="chat-project">${escapeHtml(projectLabel)}</span>`
          : ""
      }</h1>
      ${newChat ? `<button class="icon accent-new" type="button" data-new-chat ${state.creatingSession ? "disabled" : ""} aria-label="New chat" title="New chat">+</button>` : ""}
      ${menu ? `
        <div class="menu-wrap">
          <button class="icon" type="button" data-chat-menu aria-label="More">⋯</button>
          ${state.menuOpen ? `
            <div class="menu" role="menu">
              <button type="button" data-open-agent>Open agent session</button>
            </div>
          ` : ""}
        </div>
      ` : ""}
    </div>
  `;
}

function setupScreen() {
  const pair = state.setupPair;
  return `
    <div class="screen">
      <div class="scroll setup">
        <h1>PA</h1>
        <p class="lede">Pair this device with the PA host. Prefer the QR — paste is only a fallback.</p>
        ${state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : ""}
        ${pair?.qrSvg ? `
          <div class="setup-qr" aria-label="Pairing QR code">${pair.qrSvg}</div>
          <p class="muted setup-qr-hint">Open your phone's Camera app and point it at this QR code (Tailscale on). It opens PA and pairs automatically.</p>
        ` : `
          <p class="muted setup-qr-hint">On the PA host, open <code>http://127.0.0.1:8788/pair</code> (or this screen in a local browser) to show the QR code, then scan it with your phone's Camera app.</p>
        `}
        <details class="setup-advanced">
          <summary>Paste token instead</summary>
          <div class="field">
            <span>Paste pairing JSON / token</span>
            <textarea data-setup-paste rows="4" placeholder='{"url":"https://…","token":"…"}'>${escapeHtml(state.setupPaste)}</textarea>
          </div>
          <div class="field">
            <span>Server</span>
            <input type="text" data-setup-server value="${escapeHtml(state.setupServer)}">
          </div>
          <div class="field">
            <span>Token</span>
            <input type="password" data-setup-token value="${escapeHtml(state.setupToken)}" autocomplete="off">
          </div>
          <button class="send block" type="button" data-connect ${state.connecting ? "disabled" : ""}>
            ${state.connecting ? "Connecting…" : "Connect"}
          </button>
        </details>
      </div>
    </div>
  `;
}

function homeScreen() {
  const tiles = homeTiles(state.plugins);
  const grid = tiles.map((plugin) => {
    const tileCount = pluginBadgeCounts[plugin.id] || 0;
    const badge = tileCount > 0
      ? `<span class="plugin-badge" aria-label="${tileCount} open">${tileCount}</span>`
      : "";
    return `
    <button class="plugin-tile" type="button" data-plugin="${escapeHtml(plugin.id)}">
      ${badge}
      <span class="plugin-symbol">${escapeHtml(plugin.symbol || "•")}</span>
      <strong>${escapeHtml(plugin.name)}</strong>
      <span>${escapeHtml(plugin.subtitle || "")}</span>
    </button>
  `;
  }).join("");

  return `
    <div class="screen">
      <div class="bar">
        <h1>Home</h1>
        <button class="icon accent-new" type="button" data-new-chat ${state.creatingSession ? "disabled" : ""} aria-label="New chat" title="New chat">+</button>
        <button class="ghost" type="button" data-hard-refresh>Refresh</button>
        <button class="ghost" type="button" data-sign-out>Sign out</button>
      </div>
      <div class="scroll home-scroll">
        ${statusBanner()}
        <div class="brand">
          <strong>PA</strong>
          <span>Projects, plugins, and memory on your mesh.</span>
        </div>
        ${state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : ""}
        ${
          state.badgePromptVisible
            ? `<div class="badge-prompt" role="status">
                <p>Show the open to-do count on the Home Screen icon. iPhone needs notification permission for that badge.</p>
                <div class="badge-prompt-actions">
                  <button class="send" type="button" data-badge-allow>Allow</button>
                  <button class="ghost" type="button" data-badge-dismiss>Not now</button>
                </div>
              </div>`
            : ""
        }
        <div class="plugin-grid">${grid}</div>
      </div>
    </div>
  `;
}

function projectsScreen() {
  // Catalog always lives under PA — show every project regardless of area/cwd.
  const pluginId = state.screen.pluginId || "pa";
  const plugin = pluginById(state.plugins, pluginId) || pluginById(homeTiles(state.plugins), pluginId);
  const title = pluginId === "pa" ? "Projects" : (plugin?.name || "Projects");
  const list = projectsForPlugin("pa", state.projects);
  const rows = list.length
    ? list.map((p) => `
        <button class="row" type="button" data-project="${escapeHtml(p.id)}">
          <strong>${escapeHtml(p.name || p.title || p.id)}</strong>
          <span>${escapeHtml(p.cwd || p.subtitle || "")}</span>
        </button>
      `).join("")
    : `<p class="empty">No projects yet. Create one to park chats.</p>`;

  return `
    <div class="screen">
      ${bar(title)}
      <div class="scroll">
        ${statusBanner()}
        ${state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : ""}
        <button class="send block" type="button" data-new-project style="margin-bottom:12px">New project</button>
        ${projectSheetHtml()}
        ${rows}
      </div>
    </div>
  `;
}

function sessionsScreen() {
  const title = state.project?.name || state.project?.title || "Sessions";
  const rows = state.sessions.length
    ? state.sessions.map((s) => {
        const running = s.turn_state && s.turn_state !== "idle";
        const stamp = when(s.updated_at || s.created_at);
        return `
        <button class="row" type="button" data-session="${escapeHtml(s.id)}">
          <strong>${escapeHtml(s.title || "Chat")}${running ? ` <span class="pill working">Working</span>` : ""}</strong>
          <span>${escapeHtml(stamp || "")}</span>
        </button>
      `;
      }).join("")
    : `<p class="empty">No chats yet. Start one below.</p>`;

  return `
    <div class="screen">
      ${bar(title)}
      <div class="scroll">
        ${statusBanner()}
        ${state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : ""}
        <button class="send block" type="button" data-new-session style="margin-bottom:12px" ${state.creatingSession ? "disabled" : ""}>
          ${state.creatingSession ? "Opening…" : "New chat"}
        </button>
        ${rows}
      </div>
    </div>
  `;
}

function chatScreen() {
  const title = state.session?.title || "Chat";
  const agentId =
    state.agentInfo?.agentId
    || state.agentInfo?.agent_id
    || state.agentInfo?.harnessAgentId
    || state.agentInfo?.id
    || "";
  const agentProvider = String(
    state.agentInfo?.live?.provider
    || state.agentInfo?.provider
    || "pi",
  ).trim().toLowerCase() || "pi";
  const agentLabel = `${agentProvider.charAt(0).toUpperCase()}${agentProvider.slice(1)} agent`;
  const agentBlock = state.agentLoading
    ? `<div class="agent-sheet">Loading agent…</div>`
    : (state.agentInfo
      ? `<div class="agent-sheet">${escapeHtml(agentLabel)}: <code>${escapeHtml(agentId || JSON.stringify(state.agentInfo))}</code></div>`
      : "");

  return `
    <div class="screen chat-screen">
      ${bar(title, { menu: true })}
      <div class="scroll chat-scroll">
        <div class="chat-lane">
          ${statusBanner()}
          ${state.error ? `<p class="error">${escapeHtml(state.error)}</p>` : ""}
          ${state.notice ? `<p class="notice">${escapeHtml(state.notice)}</p>` : ""}
          ${agentBlock}
          ${messagesHtml(state.messages, { elapsedMs: busyElapsedMs() })}
          ${workingHtml(state.busy, state.messages, { elapsedMs: busyElapsedMs() })}
        </div>
      </div>
      ${composerHtml({
        draft: state.draft,
        sending: state.sending,
        working: chatLooksBusy(),
        stopping: state.stopping,
        recording: state.recording,
        transcribing: state.transcribing,
        attachments: state.pendingAttachments,
        disabled: state.offline && state.bridgeUnreachable,
        voiceReady: state.voiceReady,
      })}
    </div>
  `;
}

function memoryScreen() {
  return `
    <div class="screen">
      ${bar("Memory")}
      ${memoryHtml({
        profile: state.memoryDraft,
        projects: state.memory.projects,
        digests: state.memory.digests,
        saving: state.memorySaving,
        error: state.error,
        notice: state.notice,
      })}
    </div>
  `;
}

function pluginScreen() {
  const plugin = pluginById(state.plugins, state.screen.pluginId)
    || pluginById(homeTiles(state.plugins), state.screen.pluginId);
  if (!plugin) {
    return `
      <div class="screen">
        ${bar("Plugin")}
        <div class="scroll"><p class="empty">Unknown plugin.</p></div>
      </div>
    `;
  }
  if (plugin.hasUi && plugin.uiPath) {
    const src = String(plugin.uiPath).startsWith("/")
      ? plugin.uiPath
      : `/plugin/${encodeURIComponent(plugin.id)}/`;
    return `
      <div class="screen">
        ${bar(plugin.name)}
        <iframe class="plugin-frame" title="${escapeHtml(plugin.name)}" src="${escapeHtml(src)}" sandbox="allow-scripts allow-forms allow-popups allow-downloads allow-presentation" referrerpolicy="no-referrer"></iframe>
      </div>
    `;
  }
  return `
    <div class="screen">
      ${bar(plugin.name)}
      <div class="scroll">
        <p class="lede">${escapeHtml(plugin.subtitle || "")}</p>
        <p class="empty">Projects and chats live under the PA plugin.</p>
      </div>
    </div>
  `;
}

function draw() {
  if (!state.configured) {
    unmountFeatures({ stop: true });
    void loadSetupPairQr();
    patch(app, setupScreen(), { stickBottom: false });
    return;
  }
  if (state.screen.name === "plugin" && isFeaturePlugin(state.screen.pluginId, state.plugins)) {
    if (mountFeaturePlugin(state.screen.pluginId)) return;
  }
  unmountFeatures();
  switch (state.screen.name) {
    case "projects":
      patch(app, projectsScreen(), { stickBottom: false });
      break;
    case "sessions":
      patch(app, sessionsScreen(), { stickBottom: false });
      break;
    case "chat":
      patch(app, chatScreen(), {
        stickBottom: chatFollowBottom,
        scrollSelector: ".chat-scroll",
      });
      bindEscapeHatch();
      break;
    case "memory":
      patch(app, memoryScreen(), { stickBottom: false });
      break;
    case "plugin":
      patch(app, pluginScreen(), { stickBottom: false });
      break;
    case "home":
    default:
      patch(app, homeScreen(), { stickBottom: false });
      break;
  }
}

// Scroll does not bubble; capture so morphdom remounts never stack listeners.
app.addEventListener(
  "scroll",
  (event) => {
    const scroll = event.target;
    if (!(scroll instanceof Element) || !scroll.classList.contains("chat-scroll")) return;
    chatFollowBottom = isNearBottom(scroll, 80);
  },
  { passive: true, capture: true },
);

app.addEventListener("click", (event) => {
  const fileChip = event.target.closest("a.msg-file-chip");
  if (fileChip && app.contains(fileChip)) {
    void handleFileChipClick(event, fileChip);
    return;
  }

  const t = event.target.closest(
    "[data-connect],[data-sign-out],[data-hard-refresh],[data-back],[data-home],[data-plugin],[data-project],[data-session],[data-new-project],[data-project-save],[data-project-cancel],[data-new-session],[data-new-chat],[data-send],[data-stop],button[data-attach],[data-remove-attach],[data-mic],[data-cancel-voice],[data-memory-save],[data-open-agent],[data-chat-menu],[data-badge-allow],[data-badge-dismiss]",
  );
  if (!t) {
    if (state.menuOpen && !event.target.closest(".menu-wrap")) {
      state.menuOpen = false;
      render();
    }
    return;
  }

  if (t.matches("[data-connect]")) {
    void connect();
    return;
  }
  if (t.matches("[data-sign-out]")) {
    signOut();
    return;
  }
  if (t.matches("[data-hard-refresh]")) {
    void hardRefresh();
    return;
  }
  if (t.matches("[data-badge-allow]")) {
    void (async () => {
      const result = await requestBadgePermission();
      state.badgePromptVisible = shouldOfferBadgePermission();
      if (result === "granted") {
        dismissBadgePrompt();
        state.badgePromptVisible = false;
        await syncAppBadge(openTodoCount);
      }
      render();
    })();
    return;
  }
  if (t.matches("[data-badge-dismiss]")) {
    dismissBadgePrompt();
    state.badgePromptVisible = false;
    render();
    return;
  }
  if (t.matches("[data-home]")) {
    applyScreen(showHome());
    render();
    void refreshHomeData().then(render);
    return;
  }
  if (t.matches("[data-back]")) {
    const next = goBack(state.screen);
    if (next.name === "sessions") {
      void openSessions(next.projectId, next.pluginId);
      return;
    }
    applyScreen(next);
    if (next.name === "home") {
      render();
      void refreshHomeData().then(render);
      return;
    }
    if (next.name === "projects") {
      render();
      void refreshProjects().then(render);
      return;
    }
    render();
    return;
  }
  if (t.matches("[data-plugin]")) {
    void openPlugin(t.getAttribute("data-plugin"));
    return;
  }
  if (t.matches("[data-project]")) {
    void openSessions(t.getAttribute("data-project"), state.screen.pluginId);
    return;
  }
  if (t.matches("[data-session]")) {
    void openChat(state.screen.projectId, t.getAttribute("data-session"), state.screen.pluginId);
    return;
  }
  if (t.matches("[data-new-project]")) {
    openProjectSheet();
    return;
  }
  if (t.matches("[data-project-cancel]")) {
    closeProjectSheet();
    return;
  }
  if (t.matches("[data-project-save]")) {
    void createProject();
    return;
  }
  if (t.matches("[data-new-session]")) {
    void createSession();
    return;
  }
  if (t.matches("[data-new-chat]")) {
    void createUnfiledChat();
    return;
  }
  if (t.matches("button[data-attach]")) {
    event.preventDefault();
    if (state.busy || state.sending || state.transcribing) return;
    attachFileInput.value = "";
    attachFileInput.click();
    return;
  }
  if (t.matches("[data-remove-attach]")) {
    event.preventDefault();
    removePendingAttachment(t.getAttribute("data-remove-attach"));
    render();
    return;
  }
  if (t.matches("[data-mic]")) {
    event.preventDefault();
    void toggleVoice();
    return;
  }
  if (t.matches("[data-cancel-voice]")) {
    discardVoice(true);
    render();
    return;
  }
  if (t.matches("[data-send]")) {
    void handleSend();
    return;
  }
  if (t.matches("[data-stop]")) {
    void handleStop();
    return;
  }
  if (t.matches("[data-memory-save]")) {
    void handleSaveMemory();
    return;
  }
  if (t.matches("[data-open-agent]")) {
    void openAgentSession();
    return;
  }
  if (t.matches("[data-chat-menu]")) {
    state.menuOpen = !state.menuOpen;
    render();
  }
});

function syncComposerSendEnabled() {
  const send = app.querySelector("button[data-send]");
  if (!send) return;
  const canSend = Boolean(state.draft.trim()) || state.pendingAttachments.length > 0;
  send.disabled = !canSend;
}

app.addEventListener("input", (event) => {
  const t = event.target;
  if (t.matches("[data-setup-paste]")) state.setupPaste = t.value;
  else if (t.matches("[data-setup-server]")) state.setupServer = t.value;
  else if (t.matches("[data-setup-token]")) state.setupToken = t.value;
  else if (t.matches("[data-composer]")) {
    state.draft = t.value;
    // Send's disabled attr is baked at render time — flip it live while typing.
    syncComposerSendEnabled();
  }
  else if (t.matches("[data-memory-profile]")) state.memoryDraft = t.value;
  else if (t.matches("[data-project-name]")) state.projectName = t.value;
  else if (t.matches("[data-project-cwd]")) state.projectCwd = t.value;
});

app.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    const preview = document.getElementById("pa-file-preview");
    if (preview && !preview.hidden) {
      event.preventDefault();
      closeFilePreview();
      return;
    }
  }
  if (event.target.matches("[data-composer]") && event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    if (state.recording || state.transcribing || state.busy || state.stopping) return;
    void handleSend();
  }
});

app.addEventListener("paste", (event) => {
  if (state.screen.name !== "chat") return;
  if (state.busy || state.sending || state.transcribing) return;
  const file = mediaFileFromClipboard(event.clipboardData);
  if (!file) return;
  event.preventDefault();
  if (addPendingAttachments([file])) {
    state.error = "";
    state.notice = "";
    render();
  }
});

onConnectivityChange((online) => {
  state.offline = !online;
  if (online) void pingBridge().then(render);
  else render();
});

// Returning from another app: iOS suspends the PWA (fetch streams die,
// timers freeze), so nothing re-pings the bridge or reconnects the chat
// feed on its own — the UI just sat on a stale "Bridge unreachable".
// Re-probe (with retry) and, in chat, restart the live feed so it
// re-snapshots and resubscribes on a fresh stream. Cached state is left
// untouched while the probe runs.
let resumeTimer = 0;
function resumeFromBackground() {
  if (resumeTimer) return;
  resumeTimer = setTimeout(() => {
    resumeTimer = 0;
    void pingBridge().then(render);
    if (state.screen.name === "chat" && state.screen.sessionId) {
      startLive(state.screen.sessionId);
    }
  }, 250);
}
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") resumeFromBackground();
  });
  window.addEventListener?.("pageshow", (event) => {
    // bfcache restore: timers/stream were frozen, treat like a return.
    if (event.persisted) resumeFromBackground();
  });
}

async function boot() {
  // Host QR: https://<magicdns>/#pair=<device-token> — pair without typing.
  // Camera often opens this in Safari; the Home Screen PWA may not share
  // localStorage, so we always await the HttpOnly cookie and, on PWA launch,
  // restore from that cookie when JS storage is empty.
  const fromQr = consumePairTokenFromLocation();
  if (fromQr) {
    await saveAuth(fromQr);
    state.configured = true;
  } else if (isConfigured()) {
    state.configured = true;
    // Await cookie issuance before any cookie-authenticated request.
    await ensureHttpOnlyCookie();
  } else if (await restoreSessionFromCookie()) {
    state.configured = true;
  }
  render();
  if (!state.configured) return;
  // Paint last-known plugins immediately so they stay openable offline.
  if (!state.plugins.length) state.plugins = pluginsForOffline();
  const todosPlugin = todosPluginId();
  if (todosPlugin) startTodoReminderWatch({ api, pluginId: todosPlugin });
  await pingBridge();
  await refreshHomeData();
  prefetchFeaturePlugins();
  render();
}

void boot();
