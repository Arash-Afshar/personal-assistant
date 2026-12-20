/**
 * Installed-PWA home-screen badge (Badging API).
 *
 * iOS/iPadOS: setAppBadge exists for Home Screen apps, but the OS only
 * paints the badge after notification permission is granted.
 * Android Chrome: Badging API is not supported (launcher dots come from
 * unread notifications only).
 */

const DISMISS_KEY = "pa-badge-prompt-dismissed";

/**
 * @param {{ navigator?: Navigator, matchMedia?: Function, document?: Document }} [globals]
 */
export function isInstalledPwa(globals = globalThis) {
  const nav = globals?.navigator;
  if (nav?.standalone === true) return true;
  try {
    if (globals.matchMedia?.("(display-mode: standalone)").matches) return true;
    if (globals.matchMedia?.("(display-mode: fullscreen)").matches) return true;
  } catch {
    /* ignore */
  }
  return false;
}

/**
 * @param {{ navigator?: Navigator }} [globals]
 */
export function appBadgeSupported(globals = globalThis) {
  return typeof globals?.navigator?.setAppBadge === "function";
}

/**
 * @param {{ Notification?: typeof Notification }} [globals]
 * @returns {"granted"|"denied"|"default"|"unsupported"}
 */
export function notificationPermission(globals = globalThis) {
  const Notification = globals?.Notification;
  if (!Notification || typeof Notification.permission !== "string") {
    return "unsupported";
  }
  return Notification.permission;
}

/**
 * @param {{ localStorage?: Storage }} [globals]
 */
export function isBadgePromptDismissed(globals = globalThis) {
  try {
    return globals.localStorage?.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * @param {{ localStorage?: Storage }} [globals]
 */
export function dismissBadgePrompt(globals = globalThis) {
  try {
    globals.localStorage?.setItem(DISMISS_KEY, "1");
  } catch {
    /* ignore */
  }
}

/**
 * Whether Home should offer an Allow button so the icon badge can appear.
 * @param {{ navigator?: Navigator, matchMedia?: Function, Notification?: typeof Notification, localStorage?: Storage }} [globals]
 */
export function shouldOfferBadgePermission(globals = globalThis) {
  if (!isInstalledPwa(globals)) return false;
  if (!appBadgeSupported(globals)) return false;
  if (isBadgePromptDismissed(globals)) return false;
  return notificationPermission(globals) === "default";
}

/**
 * User-gesture entry: request notifications so iOS will paint setAppBadge.
 * @param {{ navigator?: Navigator, Notification?: typeof Notification }} [globals]
 * @returns {Promise<"granted"|"denied"|"default"|"unsupported">}
 */
export async function requestBadgePermission(globals = globalThis) {
  const Notification = globals?.Notification;
  if (!Notification || typeof Notification.requestPermission !== "function") {
    return "unsupported";
  }
  try {
    const result = await Notification.requestPermission();
    return typeof result === "string" ? result : notificationPermission(globals);
  } catch {
    return notificationPermission(globals);
  }
}

/**
 * @param {number} count Open (unfinished) items; 0 clears the badge.
 * @param {{ navigator?: Navigator }} [globals]
 * @returns {Promise<void>}
 */
export async function syncAppBadge(count, globals = globalThis) {
  const nav = globals?.navigator;
  const n = Math.max(0, Math.floor(Number(count) || 0));
  try {
    if (n > 0) {
      if (typeof nav?.setAppBadge !== "function") return;
      await nav.setAppBadge(n);
    } else {
      if (typeof nav?.clearAppBadge !== "function") return;
      await nav.clearAppBadge();
    }
  } catch {
    /* Badge is best-effort; ignore OS / permission failures. */
  }
}
