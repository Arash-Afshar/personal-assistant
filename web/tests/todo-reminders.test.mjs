import assert from "node:assert/strict";
import test from "node:test";
import { formatRemindAt } from "../js/todo-reminders.mjs";

test("formatRemindAt returns empty for bad input", () => {
  assert.equal(formatRemindAt(""), "");
  assert.equal(formatRemindAt("not-a-date"), "");
});

test("formatRemindAt formats a real ISO timestamp", () => {
  const label = formatRemindAt("2026-11-28T15:00:00-06:00");
  assert.ok(label.length > 0);
  assert.match(label, /15|3/i);
});
