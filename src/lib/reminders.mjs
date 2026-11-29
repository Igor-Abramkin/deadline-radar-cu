import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

// `/remind`, `/remind on`, `/remind off`. Anything else is a usage error.
export function parseRemind(arg) {
  const value = (arg ?? "").trim().toLowerCase();
  if (value === "") return "status";
  if (value === "on" || value === "вкл") return "on";
  if (value === "off" || value === "выкл") return "off";
  return null;
}

// Pure: the caller saves the set it gets back. "status" leaves it as it was.
export function applyReminderAction(ids, userId, action) {
  const next = new Set([...ids].map(String));
  const id = String(userId);
  if (action === "on") next.add(id);
  else if (action === "off") next.delete(id);
  return next;
}

export function loadReminders(file) {
  if (!existsSync(file)) return new Set();
  const ids = JSON.parse(readFileSync(file, "utf8"));
  return new Set(Array.isArray(ids) ? ids.map(String) : []);
}

export function saveReminders(file, ids) {
  writeFileSync(file + ".tmp", JSON.stringify([...ids].map(String).sort()));
  renameSync(file + ".tmp", file);
}
