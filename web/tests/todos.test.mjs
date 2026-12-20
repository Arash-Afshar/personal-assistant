import assert from "node:assert/strict";
import test from "node:test";
import { isFeaturePlugin, projectsForPlugin } from "../js/plugin.mjs";
import { goBack, showChat, showPlugin, showProjects, showSessions } from "../js/nav.mjs";

test("plugin with shellModule is a feature surface", () => {
  const plugins = [{ id: "todos", shellModule: "/plugin/todos/todos.mjs" }];
  assert.equal(isFeaturePlugin("todos", plugins), true);
  assert.equal(isFeaturePlugin("missing", plugins), false);
});

test("back from todos plugin returns home", () => {
  assert.deepEqual(goBack(showPlugin("todos")), {
    name: "home",
    pluginId: null,
    projectId: null,
    sessionId: null,
  });
});

test("back from projects always returns home", () => {
  assert.deepEqual(goBack(showProjects("pa")), {
    name: "home",
    pluginId: null,
    projectId: null,
    sessionId: null,
  });
  assert.deepEqual(goBack(showProjects("alpha")), {
    name: "home",
    pluginId: null,
    projectId: null,
    sessionId: null,
  });
});

test("back from sessions always returns PA project catalog", () => {
  assert.deepEqual(goBack(showSessions("p1", "beta")), showProjects("pa"));
  assert.deepEqual(goBack(showSessions("p1", "pa")), showProjects("pa"));
});

test("back from chat with a project returns that project's sessions", () => {
  assert.deepEqual(goBack(showChat("inbox1", "s1", "pa")), showSessions("inbox1", "pa"));
});

test("back from chat without a project returns home", () => {
  assert.deepEqual(goBack(showChat(null, "s1", null)), {
    name: "home",
    pluginId: null,
    projectId: null,
    sessionId: null,
  });
});

test("PA plugin lists every project", () => {
  const projects = [
    { id: "1", name: "PA", area: "pa", cwd: "/home/you/repos/pa-core" },
    { id: "2", name: "Alpha", area: "alpha", cwd: "/home/you/repos/alpha" },
    { id: "3", name: "Beta", area: "beta", cwd: "/home/you/repos/beta" },
    { id: "4", name: "Gamma", area: "gamma", cwd: "/home/you/media/gamma" },
  ];
  assert.equal(projectsForPlugin("pa", projects).length, 4);
  assert.equal(projectsForPlugin(null, projects).length, 4);
  assert.equal(projectsForPlugin("alpha", projects).length, 1);
  assert.equal(projectsForPlugin("beta", projects).length, 1);
  assert.equal(projectsForPlugin("gamma", projects).length, 1);
});
