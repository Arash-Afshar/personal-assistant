/**
 * PA Host — agent-driven setup + runtime control dashboard.
 */

function $(sel, root = document) {
  return root.querySelector(sel);
}

function $$(sel, root = document) {
  return [...root.querySelectorAll(sel)];
}

async function invoke(cmd, args = {}) {
  const fn = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke;
  if (typeof fn !== "function") {
    throw new Error(`Tauri invoke unavailable for ${cmd}`);
  }
  return fn(cmd, args);
}

function toast(msg, ms = 2800) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), ms);
}

const state = {
  snap: null,
  busy: false,
  view: "loading",
};

function setupReady(snap) {
  if (!snap) return false;
  const dir = (snap.config?.installDir || "").trim();
  const token = (snap.pairToken || "").trim();
  const urlOk = !!(snap.publicUrl || snap.pairUrl);
  return !!dir && !!snap.service?.healthOk && !!token && urlOk;
}

function shouldShowDashboard(snap) {
  const cfg = snap?.config;
  if (!cfg || cfg.uninstalled) return false;
  if (cfg.onboardingComplete && (cfg.installDir || "").trim()) return true;
  return setupReady(snap);
}

function setBusy(on) {
  state.busy = on;
  document.documentElement.classList.toggle("pa-busy", !!on);
  $$("button").forEach((b) => {
    if (b.dataset.keepEnabled) return;
    if (on) b.dataset.wasDisabled = b.disabled ? "1" : "0";
    if (on) b.disabled = true;
    else if (b.dataset.wasDisabled === "0") b.disabled = false;
  });
}

function showProgress(title, label, pct) {
  document.documentElement.classList.add("pa-busy");
  const overlay = $("#progress-overlay");
  overlay.classList.remove("hidden");
  $("#progress-title").textContent = title || "Working…";
  $("#progress-label").textContent = label || "";
  const n = Math.max(0, Math.min(100, Number(pct) || 0));
  $("#progress-fill").style.width = `${n}%`;
  $("#progress-pct").textContent = `${Math.round(n)}%`;
}

function hideProgress() {
  $("#progress-overlay").classList.add("hidden");
  if (!state.busy) document.documentElement.classList.remove("pa-busy");
}

function showView(name) {
  state.view = name;
  $("#view-not-configured").classList.toggle("hidden", name !== "not-configured");
  $("#view-dashboard").classList.toggle("hidden", name !== "dashboard");
  $("#view-uninstalled").classList.toggle("hidden", name !== "uninstalled");
  $("#main").style.overflow = name === "dashboard" ? "hidden" : "auto";
}

function renderSetupHint(snap) {
  const hint = $("#setup-hint");
  if (!snap) {
    hint.classList.add("hidden");
    return;
  }
  const parts = [];
  if (!(snap.config?.installDir || "").trim()) {
    parts.push("Install folder not recorded in Host config yet.");
  }
  if (!snap.service?.healthOk) {
    parts.push("PA is not healthy at /api/health yet.");
  }
  if (!(snap.pairToken || "").trim()) {
    parts.push("Pair token missing (~/.local/state/pa/device.token).");
  }
  if (!parts.length) {
    hint.textContent = "Looks ready — click Check status to open the dashboard.";
    hint.className = "hint ok";
    hint.classList.remove("hidden");
    return;
  }
  hint.textContent = parts.join(" ");
  hint.className = "hint";
  hint.classList.remove("hidden");
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return "—";
  const units = ["B", "KiB", "MiB", "GiB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

async function refreshStorage() {
  try {
    const s = await invoke("storage_stats");
    $("#storage-summary").textContent = `${fmtBytes(s.summaryBytes)} · ${fmtBytes(s.dbBytes)} total`;
    $("#storage-audit").textContent = `${fmtBytes(s.auditBytes)} · ${s.auditEvents} events, ${s.toolCalls} tool calls`;
  } catch {
    $("#storage-summary").textContent = "—";
    $("#storage-audit").textContent = "—";
  }
}

function renderDashboard(snap) {
  const url = snap.publicUrl || snap.service?.localUrl || "http://127.0.0.1:8788";
  const pairUrl = snap.pairUrl || url;
  $("#dash-url").textContent = url;
  $("#dash-pair-url").textContent = pairUrl;
  $("#dash-pair-token").textContent = snap.pairToken || "—";

  const qr = $("#dash-qr");
  if (snap.qrSvg && String(snap.qrSvg).includes("<svg")) {
    qr.innerHTML = snap.qrSvg;
  } else {
    const src = `https://api.qrserver.com/v1/create-qr-code/?size=200x200&margin=10&ecc=M&data=${encodeURIComponent(pairUrl)}`;
    qr.innerHTML = `<img src="${src}" width="200" height="200" alt="PA pair QR code" />`;
  }

  const svc = snap.service || {};
  const pill = $("#status-pill");
  if (svc.healthOk) {
    pill.textContent = "Running";
    pill.className = "pill ok";
  } else if (svc.running) {
    pill.textContent = "Starting…";
    pill.className = "pill warn";
  } else {
    pill.textContent = "Stopped";
    pill.className = "pill bad";
  }

  $("#svc-state").textContent = svc.running ? "Running" : "Stopped";
  $("#svc-health").textContent = svc.healthOk ? "OK" : "Failing";
  $("#svc-dir").textContent = snap.config?.installDir || "—";
  refreshStorage().catch(() => {});

  const errBox = $("#svc-errors");
  const errs = svc.errors || [];
  if (errs.length) {
    errBox.classList.remove("hidden");
    errBox.textContent = errs.slice(0, 20).join("\n");
  } else {
    errBox.classList.add("hidden");
    errBox.textContent = "";
  }
}

function renderUninstalled(snap) {
  const dir = snap.config?.lastInstallDir || snap.config?.installDir || "—";
  $("#left-dir").textContent = dir;
  $("#status-pill").textContent = "Uninstalled";
  $("#status-pill").className = "pill";
}

async function refreshSnapshot() {
  const snap = await invoke("get_snapshot");
  state.snap = snap;

  const cfg = snap.config;
  if (cfg?.uninstalled) {
    showView("uninstalled");
    renderUninstalled(snap);
    return snap;
  }
  if (shouldShowDashboard(snap)) {
    showView("dashboard");
    renderDashboard(snap);
    return snap;
  }

  showView("not-configured");
  renderSetupHint(snap);
  return snap;
}

async function checkSetupStatus() {
  setBusy(true);
  $("#setup-hint").classList.add("hidden");
  try {
    const snap = await refreshSnapshot();
    if (state.view === "dashboard") {
      // Record completion so later launches go straight to the dashboard.
      try { await invoke("mark_setup_complete"); } catch { /* dashboard already shown */ }
      toast("PA is ready");
    } else {
      renderSetupHint(snap);
      toast("Not configured yet — see hints below", 4000);
    }
  } catch (e) {
    toast(String(e), 5000);
  } finally {
    setBusy(false);
  }
}

function bind() {
  $("#check-setup-btn").addEventListener("click", () => void checkSetupStatus());

  $("#open-btn").addEventListener("click", () => invoke("open_pa_url").catch((e) => toast(String(e))));
  $("#copy-url-btn").addEventListener("click", async () => {
    const url = $("#dash-url").textContent;
    try {
      await navigator.clipboard.writeText(url);
      toast("Copied URL");
    } catch {
      toast("Could not copy");
    }
  });
  $("#copy-pair-btn").addEventListener("click", async () => {
    const tok = state.snap?.pairToken || $("#dash-pair-token").textContent;
    if (!tok || tok === "—") {
      toast("No pair code yet");
      return;
    }
    try {
      await navigator.clipboard.writeText(tok);
      toast("Copied pair code");
    } catch {
      toast("Could not copy");
    }
  });

  $("#restart-btn").addEventListener("click", async () => {
    setBusy(true);
    showProgress("Restarting", "Restarting PA services…", 30);
    try {
      const snap = await invoke("restart_service");
      state.snap = snap;
      renderDashboard(snap);
      showProgress("Restarting", "Done", 100);
      toast(snap.service?.healthOk ? "Restarted" : "Restart attempted");
    } catch (e) {
      toast(String(e), 5000);
    } finally {
      hideProgress();
      setBusy(false);
    }
  });

  $("#refresh-dash-btn").addEventListener("click", () =>
    refreshSnapshot().then(() => toast("Refreshed"))
  );
  $("#open-dir-btn").addEventListener("click", () =>
    invoke("open_install_dir").catch((e) => toast(String(e)))
  );
  $("#left-open-dir-btn").addEventListener("click", () =>
    invoke("open_install_dir").catch((e) => toast(String(e)))
  );

  $("#uninstall-btn").addEventListener("click", async () => {
    const ok = confirm(
      "Uninstall PA?\n\nThis stops services, removes the database and config.\nYour install folder will remain on disk."
    );
    if (!ok) return;
    setBusy(true);
    showProgress("Uninstalling", "Stopping services and removing state…", 40);
    try {
      const snap = await invoke("uninstall_pa");
      state.snap = snap;
      showView("uninstalled");
      renderUninstalled(snap);
      toast("Uninstalled");
    } catch (e) {
      toast(String(e), 5000);
    } finally {
      hideProgress();
      setBusy(false);
    }
  });

  $("#reinstall-btn").addEventListener("click", () => void checkSetupStatus());

  document.addEventListener("click", (ev) => {
    const a = ev.target.closest("[data-open-url]");
    if (!a) return;
    ev.preventDefault();
    const url = a.dataset.url || a.getAttribute("href");
    if (!url || url === "#") return;
    invoke("open_external", { url }).catch((e) => toast(String(e)));
  });
}

async function boot() {
  bind();
  try {
    await refreshSnapshot();
  } catch (e) {
    $("#status-pill").textContent = "Error";
    $("#status-pill").className = "pill bad";
    showView("not-configured");
    toast(String(e), 6000);
  }
  setInterval(() => {
    if (state.view === "dashboard" && !state.busy) {
      refreshSnapshot().catch(() => {});
    }
  }, 8000);
}

boot();