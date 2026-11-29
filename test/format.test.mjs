import { test } from "node:test";
import assert from "node:assert/strict";
import { reminderTitle } from "../src/lib/format.mjs";

test("the reminder header declines день, дня and дней", () => {
  assert.equal(reminderTitle(3), "🔥 Дедлайн через 3 ч");
  assert.equal(reminderTitle(24), "⚠️ Дедлайн завтра");
  assert.equal(reminderTitle(48), "📅 Через 2 дня дедлайн");
  assert.equal(reminderTitle(72), "📅 Через 3 дня дедлайн");
  assert.equal(reminderTitle(96), "📅 Через 4 дня дедлайн");
  assert.equal(reminderTitle(120), "📅 Через 5 дней дедлайн");
  assert.equal(reminderTitle(11 * 24), "📅 Через 11 дней дедлайн");
  assert.equal(reminderTitle(21 * 24), "📅 Через 21 день дедлайн");
  assert.equal(reminderTitle(22 * 24), "📅 Через 22 дня дедлайн");
});
