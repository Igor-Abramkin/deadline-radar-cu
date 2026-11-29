import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyReminderAction, loadReminders, parseRemind, saveReminders } from "../src/lib/reminders.mjs";

test("parseRemind accepts on, off and a bare command", () => {
  assert.equal(parseRemind(""), "status");
  assert.equal(parseRemind("  "), "status");
  assert.equal(parseRemind("on"), "on");
  assert.equal(parseRemind("OFF"), "off");
  assert.equal(parseRemind("вкл"), "on");
  assert.equal(parseRemind("выкл"), "off");
  assert.equal(parseRemind("maybe"), null);
  assert.equal(parseRemind("on please"), null);
});

test("opt in and opt out round-trip through the file", () => {
  const file = join(mkdtempSync(join(tmpdir(), "remind-")), "reminders.json");
  assert.deepEqual([...loadReminders(file)], []);
  const on = applyReminderAction(loadReminders(file), 7, "on");
  saveReminders(file, on);
  const both = applyReminderAction(loadReminders(file), "8", "on");
  saveReminders(file, both);
  assert.deepEqual([...loadReminders(file)], ["7", "8"]);
  saveReminders(file, applyReminderAction(loadReminders(file), 7, "off"));
  assert.deepEqual([...loadReminders(file)], ["8"]);
  assert.deepEqual([...applyReminderAction(loadReminders(file), 8, "status")], ["8"]);
});
