/**
 * Plugins from GET /api/plugins (plugins + built-in PA tile).
 * Last-known plugin tiles are snapshotted so Home still lists plugins
 * when the bridge is unreachable (phone may still have cellular).
 */

import { api } from "./api.mjs";
import { SNAPSHOT_KEYS, readSnapshot, writeSnapshot } from "./snapshot-store.mjs";

export const BUILTIN_PA = Object.freeze({
  id: "pa",
  name: "PA",
  subtitle: "All projects and chats",
  symbol: "✦",
  hasUi: false,
  uiPath: null,
  builtin: true,
  shellModule: null,
  styleHref: null,
});

export const MEMORY_TILE = Object.freeze({
  id: "memory",
  name: "Memory",
  subtitle: "Profile, projects, and digests",
  symbol: "◉",
  hasUi: true,
  uiPath: null,
  builtin: true,
  shellModule: null,
  styleHref: null,
});

function normalizePlugin(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  if (!id) return null;
  const shellModule = raw.shellModule || raw.shell_module || null;
  const styleHref = raw.styleHref || raw.style_href || null;
  return {
    id,
    name: String(raw.name || raw.title || id),
    subtitle: String(raw.subtitle || ""),
    symbol: String(raw.symbol || "•"),
    hasUi: Boolean(raw.hasUi ?? raw.has_ui),
    uiPath: raw.uiPath || raw.ui_path || null,
    builtin: Boolean(raw.builtin),
    shellModule: shellModule ? String(shellModule) : null,
    styleHref: styleHref ? String(styleHref) : null,
    area: raw.area ? String(raw.area) : "",
  };
}

/** Ensure PA is present; plugins may already include it. */
export function mergePlugins(remote = []) {
  const list = [];
  const seen = new Set();
  for (const item of remote) {
    const plugin = normalizePlugin(item);
    if (!plugin || seen.has(plugin.id)) continue;
    seen.add(plugin.id);
    list.push(plugin);
  }
  if (!seen.has(BUILTIN_PA.id)) {
    list.unshift({ ...BUILTIN_PA });
  }
  return list;
}

export function pluginById(plugins, id) {
  return (plugins || []).find((plugin) => plugin.id === id) || null;
}

export function readCachedPlugins(storage) {
  const snap = readSnapshot(SNAPSHOT_KEYS.plugins, storage);
  const list = Array.isArray(snap?.plugins) ? snap.plugins : [];
  return mergePlugins(list);
}

export function writeCachedPlugins(plugins, storage) {
  const list = (plugins || [])
    .map((plugin) => normalizePlugin(plugin))
    .filter((plugin) => plugin && plugin.id !== MEMORY_TILE.id);
  return writeSnapshot(SNAPSHOT_KEYS.plugins, { plugins: list }, storage);
}

/** Prefer last /api/plugins snapshot; otherwise only built-in PA (no seeded personal plugins). */
export function pluginsForOffline(storage) {
  return readCachedPlugins(storage);
}

export async function loadPlugins() {
  const body = await api("/api/plugins");
  const plugins = mergePlugins(body.plugins || []);
  writeCachedPlugins(plugins);
  return plugins;
}

/** Home tiles: API plugins (with PA) + Memory. */
export function homeTiles(plugins) {
  const tiles = mergePlugins(plugins);
  if (!tiles.some((h) => h.id === MEMORY_TILE.id)) {
    tiles.push({ ...MEMORY_TILE });
  }
  return tiles;
}

/** In-shell feature surface when the plugin advertises `ui.shell_module`. */
export function isFeaturePlugin(id, plugins) {
  const plugin = pluginById(plugins || readCachedPlugins(), id);
  return Boolean(plugin?.shellModule);
}

/**
 * Soft area/cwd matching for plugin→chat helpers.
 * Browse is not plugin-scoped: the PA plugin lists every project.
 */
export function pluginMatches(pluginId, project, plugins) {
  if (!pluginId || !project) return false;
  const id = String(pluginId);
  if (id === "pa") return true;
  const area = String(project.area || "").toLowerCase();
  const path = String(project.cwd || "").toLowerCase();
  const plugin = pluginById(plugins || [], id);
  const pluginArea = String(plugin?.area || id).toLowerCase();
  if (area === pluginArea || area === id) return true;
  if (path.includes(`/${id}`) || path.endsWith(`/${id}`)) return true;
  return false;
}

/** PA (and unscoped) = full catalog. Other plugin ids only for canonical/auto-attach helpers. */
export function projectsForPlugin(pluginId, projects, plugins) {
  if (!pluginId || pluginId === "pa") return (projects || []).slice();
  return (projects || []).filter((project) => pluginMatches(pluginId, project, plugins));
}

export function canonicalProject(pluginId, projects, pluginName = "", plugins) {
  const hits = projectsForPlugin(pluginId, projects, plugins);
  const tagged = hits.find((project) => String(project.area || "").toLowerCase() === String(pluginId));
  if (tagged) return tagged;
  const names = new Set([String(pluginName || "").toLowerCase(), String(pluginId).toLowerCase()]);
  const named = hits.find((project) => names.has(String(project.name || "").toLowerCase()));
  if (named) return named;
  return hits[0] || null;
}
