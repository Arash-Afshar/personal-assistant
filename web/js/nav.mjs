/**
 * Screen stack for home → plugins / memory → projects → sessions → chat.
 * Project browse is only under the PA plugin; feature plugins are UI surfaces only.
 */

export function showHome() {
  return {
    name: "home",
    pluginId: null,
    projectId: null,
    sessionId: null,
  };
}

export function showPlugin(pluginId) {
  return {
    name: "plugin",
    pluginId,
    projectId: null,
    sessionId: null,
  };
}

export function showMemory() {
  return {
    name: "memory",
    pluginId: null,
    projectId: null,
    sessionId: null,
  };
}

export function showProjects(pluginId = null) {
  return {
    name: "projects",
    pluginId,
    projectId: null,
    sessionId: null,
  };
}

export function showSessions(projectId, pluginId = null) {
  return {
    name: "sessions",
    pluginId,
    projectId,
    sessionId: null,
  };
}

export function showChat(projectId, sessionId, pluginId = null) {
  return {
    name: "chat",
    pluginId,
    projectId,
    sessionId,
  };
}

export function goBack(screen) {
  switch (screen.name) {
    case "chat":
      // Chats without a project (legacy) go home; otherwise back to that project's sessions.
      if (!screen.projectId) {
        return showHome();
      }
      return showSessions(screen.projectId, screen.pluginId || "pa");
    case "sessions":
      // Project catalog is always under PA — plugins no longer own project browse.
      return showProjects("pa");
    case "projects":
      return showHome();
    case "plugin":
    case "memory":
      return showHome();
    case "home":
    default:
      return showHome();
  }
}
