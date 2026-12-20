/**
 * Load in-shell feature plugins from discovered plugins (`ui.shell_module`).
 * Product plugin UI must not live under pa-core/web/js.
 */

import { loadPlugins, readCachedPlugins } from "./plugin.mjs";

const cache = new Map();
const stylesReady = new Set();

function catalogPlugins() {
  return readCachedPlugins();
}

function pluginEntry(pluginId, plugins = catalogPlugins()) {
  const id = String(pluginId || "");
  return (plugins || []).find((plugin) => plugin.id === id) || null;
}

function ensurePluginStyles(pluginId, styleHref) {
  if (!styleHref || stylesReady.has(pluginId)) return;
  if (document.querySelector(`link[data-pa-plugin-style="${pluginId}"]`)) {
    stylesReady.add(pluginId);
    return;
  }
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = styleHref;
  link.dataset.paPluginStyle = pluginId;
  document.head.appendChild(link);
  stylesReady.add(pluginId);
}

function pascalPluginId(pluginId) {
  return String(pluginId || "")
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

/** Resolve mount(root, ctx) or a legacy mount<PluginId> export / … */
export function mountPluginModule(mod, pluginId, root, ctx = {}) {
  if (!mod) return null;
  if (typeof mod.mount === "function") return mod.mount(root, ctx);
  const named = mod[`mount${pascalPluginId(pluginId)}`];
  if (typeof named === "function") return named(root, ctx);
  throw new Error(`Plugin "${pluginId}" has no mount export`);
}

/** Resolve unmount(opts) or a legacy unmount<PluginId> export / … */
export function unmountPluginModule(mod, pluginId, opts = {}) {
  if (!mod) return;
  if (typeof mod.unmount === "function") return mod.unmount(opts);
  const named = mod[`unmount${pascalPluginId(pluginId)}`];
  if (typeof named === "function") return named(opts);
}

/**
 * Optional plugin module hooks for shell integration (badges, speak/type, …).
 * Legacy todos exports (refreshTodosSnapshot / cachedOpenTodoCount) still work.
 */
export function cachedPluginBadgeCount(mod) {
  if (!mod) return 0;
  if (typeof mod.cachedBadgeCount === "function") {
    return Math.max(0, Number(mod.cachedBadgeCount()) || 0);
  }
  if (typeof mod.cachedOpenTodoCount === "function") {
    return Math.max(0, Number(mod.cachedOpenTodoCount()) || 0);
  }
  return 0;
}

export async function refreshPluginBadgeCount(mod) {
  if (!mod) return 0;
  if (typeof mod.refreshShellBadge === "function") {
    return Math.max(0, Number(await mod.refreshShellBadge()) || 0);
  }
  if (typeof mod.getBadgeCount === "function") {
    try {
      return Math.max(0, Number(await mod.getBadgeCount()) || 0);
    } catch {
      return cachedPluginBadgeCount(mod);
    }
  }
  if (typeof mod.refreshTodosSnapshot === "function") {
    try {
      return Math.max(0, Number(await mod.refreshTodosSnapshot()) || 0);
    } catch {
      return cachedPluginBadgeCount(mod);
    }
  }
  return 0;
}

/**
 * @param {object} mod Plugin module namespace
 * @param {string} pluginId
 * @param {{ onBack: Function, voiceEnabled: boolean, reopenPlugin: Function, shell?: object }} base
 */
export function buildFeatureMountContext(mod, pluginId, base) {
  const ctx = {
    onBack: base.onBack,
    voiceEnabled: base.voiceEnabled,
    onOpen: base.reopenPlugin,
  };
  if (mod && typeof mod.createShellContext === "function" && base.shell) {
    const extra = mod.createShellContext(base.shell);
    if (extra && typeof extra === "object") Object.assign(ctx, extra);
  }
  return ctx;
}

export async function loadFeaturePlugin(pluginId, plugins, { styles = true } = {}) {
  const id = String(pluginId || "");
  const plugin = pluginEntry(id, plugins);
  const modulePath = plugin?.shellModule;
  if (!modulePath) return null;
  // Only inject plugin CSS when actually mounting — prefetch must not override
  // the shell theme via a plugin stylesheet (:root leaks).
  if (styles) ensurePluginStyles(id, plugin.styleHref);
  if (!cache.has(id)) {
    cache.set(id, import(modulePath));
  }
  try {
    return await cache.get(id);
  } catch (error) {
    cache.delete(id);
    throw error;
  }
}

/** Warm plugin modules that advertise a shell module (e.g. home badges). */
export function prefetchFeaturePlugins(ids) {
  const plugins = catalogPlugins();
  const list = Array.isArray(ids) && ids.length
    ? ids
    : plugins.filter((plugin) => plugin.shellModule).map((plugin) => plugin.id);
  for (const id of list) {
    void loadFeaturePlugin(id, plugins, { styles: false }).catch(() => {});
  }
}

