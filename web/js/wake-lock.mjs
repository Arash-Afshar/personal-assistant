/**
 * Screen Wake Lock helper — keeps the phone from dimming/locking while the
 * user is recording or waiting on a live agent reply.
 *
 * Locks are released when the tab is hidden; we re-request on visibility.
 */

export function createScreenWakeLock(globals = globalThis) {
  let lock = null;
  let wanted = false;
  let listening = false;

  async function acquire() {
    const api = globals.navigator?.wakeLock;
    if (!wanted || !api?.request) return;
    if (globals.document?.visibilityState && globals.document.visibilityState !== "visible") {
      return;
    }
    if (lock) return;
    // Call request() before any await so a tap’s user gesture still counts
    // (needed on Safari when this runs ahead of getUserMedia).
    let pending;
    try {
      pending = api.request("screen");
    } catch {
      lock = null;
      return;
    }
    try {
      lock = await pending;
      lock.addEventListener?.("release", () => {
        lock = null;
        if (wanted) void acquire();
      });
    } catch {
      lock = null;
    }
  }

  async function drop() {
    const current = lock;
    lock = null;
    if (!current) return;
    try {
      await current.release();
    } catch {
      // already released
    }
  }

  function onVisibility() {
    if (!wanted) return;
    if (globals.document?.visibilityState === "visible") void acquire();
  }

  function listen() {
    if (listening || !globals.document?.addEventListener) return;
    globals.document.addEventListener("visibilitychange", onVisibility);
    listening = true;
  }

  function unlisten() {
    if (!listening || !globals.document?.removeEventListener) return;
    globals.document.removeEventListener("visibilitychange", onVisibility);
    listening = false;
  }

  return {
    get active() {
      return Boolean(lock);
    },
    get wanted() {
      return wanted;
    },
    async setActive(active) {
      if (active) {
        wanted = true;
        listen();
        await acquire();
        return;
      }
      wanted = false;
      unlisten();
      await drop();
    },
  };
}
