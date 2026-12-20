/**
 * Local task reminder notifications (optional remindAt on tasks).
 *
 * Coupled to a plugin task API (`/api/<pluginId>/.../reminded`); ships in core so the
 * shell can preload it offline. Plugins that support remindAt should call
 * {@link startTodoReminderWatch} with their plugin id and feed tasks via
 * {@link syncTodoReminders} when the task list changes.
 *
 * Fires when an open task's remindAt is due. Works while the PWA is open /
 * recently used; true closed-app delivery still needs Web Push later.
 */

/** @type {string | null} Plugin id opened when the user taps a reminder notification. */
let reminderPluginId = null;

/** @type {Map<string, number>} */
const timers = new Map();
/** @type {Set<string>} */
const firing = new Set();
/** @type {((path: string, init?: RequestInit) => Promise<any>) | null} */
let apiFn = null;
let pollTimer = 0;
let visibilityBound = false;
/** @type {any[]} */
let lastTasks = [];

/**
 * @param {{ api?: (path: string, init?: RequestInit) => Promise<any>; pluginId: string }} opts
 */
export function startTodoReminderWatch(opts) {
  const pluginId = String(opts?.pluginId ?? "").trim();
  if (!pluginId) return;
  reminderPluginId = pluginId;
  if (typeof opts.api === "function") apiFn = opts.api;
  if (!visibilityBound && typeof document !== "undefined") {
    visibilityBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") syncTodoReminders(lastTasks);
    });
  }
  if (!pollTimer) {
    pollTimer = window.setInterval(() => {
      syncTodoReminders(lastTasks);
    }, 30_000);
  }
  syncTodoReminders(lastTasks);
}

/**
 * @param {any[]} tasks
 */
export function syncTodoReminders(tasks) {
  if (!reminderPluginId) return;
  lastTasks = Array.isArray(tasks) ? tasks : [];
  const dueIds = new Set();

  for (const task of lastTasks) {
    if (!task?.open || !task.id || !task.remindAt || task.remindedAt) continue;
    const whenMs = Date.parse(String(task.remindAt));
    if (!Number.isFinite(whenMs)) continue;
    dueIds.add(String(task.id));
    armReminder(String(task.id), task, whenMs);
  }

  for (const [id, handle] of timers) {
    if (dueIds.has(id)) continue;
    clearTimeout(handle);
    timers.delete(id);
  }
}

/**
 * @param {string} id
 * @param {any} task
 * @param {number} whenMs
 */
function armReminder(id, task, whenMs) {
  const delay = whenMs - Date.now();
  if (delay <= 0) {
    void fireReminder(id, task);
    return;
  }
  // Browsers clamp long timeouts; re-arm from the 30s poll / visibility sync.
  if (delay > 6 * 60 * 60 * 1000) {
    if (timers.has(id)) {
      clearTimeout(timers.get(id));
      timers.delete(id);
    }
    return;
  }
  if (timers.has(id)) clearTimeout(timers.get(id));
  timers.set(
    id,
    window.setTimeout(() => {
      timers.delete(id);
      void fireReminder(id, task);
    }, delay),
  );
}

/**
 * @param {string} id
 * @param {any} task
 */
async function fireReminder(id, task) {
  if (firing.has(id)) return;
  firing.add(id);
  try {
    const permission = await ensureNotificationPermission();
    if (permission !== "granted") {
      // Avoid retry spam when the OS blocks notifications.
      markRemindedLocal(id);
      return;
    }

    const title = "To-do reminder";
    const body = String(task?.title || "Something on your list").slice(0, 120);
    const options = {
      body,
      icon: "/icons/icon-192.png",
      badge: "/icons/favicon-32.png",
      tag: `pa-todo-remind-${id}`,
      renotify: true,
      requireInteraction: true,
      vibrate: [220, 120, 220],
      data: { todoId: id, type: "todo-reminder", pluginId: reminderPluginId },
    };

    const reg = await navigator.serviceWorker?.getRegistration?.();
    if (reg && typeof reg.showNotification === "function") {
      await reg.showNotification(title, options);
    } else if (typeof Notification !== "undefined") {
      new Notification(title, options);
    } else {
      markRemindedLocal(id);
      return;
    }

    await persistReminded(id);
  } finally {
    firing.delete(id);
  }
}

/** @param {string} id */
function markRemindedLocal(id) {
  const hit = lastTasks.find((t) => String(t?.id) === id);
  if (hit) hit.remindedAt = hit.remindedAt || new Date().toISOString();
}

/** @param {string} id */
async function persistReminded(id) {
  if (!apiFn || !reminderPluginId) {
    markRemindedLocal(id);
    return;
  }
  try {
    const res = await apiFn(
      `/api/${encodeURIComponent(reminderPluginId)}/${encodeURIComponent(id)}/reminded`,
      {
        method: "POST",
        body: "{}",
      },
    );
    if (Array.isArray(res?.tasks)) {
      lastTasks = res.tasks;
      return;
    }
  } catch {
    /* fall through — keep local mark so we don't re-notify */
  }
  markRemindedLocal(id);
}

/**
 * @returns {Promise<"granted"|"denied"|"default"|"unsupported">}
 */
async function ensureNotificationPermission() {
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "granted") return "granted";
  if (Notification.permission === "denied") return "denied";
  try {
    const result = await Notification.requestPermission();
    return typeof result === "string" ? result : Notification.permission;
  } catch {
    return Notification.permission;
  }
}

/** @param {string} iso */
export function formatRemindAt(iso) {
  const ms = Date.parse(String(iso || ""));
  if (!Number.isFinite(ms)) return "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return String(iso);
  }
}