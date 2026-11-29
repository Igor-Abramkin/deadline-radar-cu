import { test } from "node:test";
import assert from "node:assert/strict";
import { welcomeMessage } from "../src/lib/welcome.mjs";

const anya = { id: 5, first_name: "Аня" };
const bot = { id: 9, first_name: "Radar", is_bot: true };

test("welcome is off until a text is configured, and bots are skipped", () => {
  assert.equal(welcomeMessage([anya], ""), null);
  assert.equal(welcomeMessage([anya], "   "), null);
  assert.equal(welcomeMessage([bot], "Правила чата"), null);
  assert.equal(welcomeMessage([], "Правила чата"), null);
});

test("people are greeted and the rules follow, with line breaks from \\n", () => {
  const text = welcomeMessage([anya, { id: 6, first_name: "<Боря>" }], "Не спамь.\\nДедлайны в теме.");
  assert.equal(
    text,
    '👋 <a href="tg://user?id=5">Аня</a>, <a href="tg://user?id=6">&lt;Боря&gt;</a>\n\nНе спамь.\nДедлайны в теме.',
  );
});

test("{names} is filled in and the extra greeting is left off", () => {
  const text = welcomeMessage([anya, bot], "Привет, {names}! Прочитай правила.");
  assert.equal(text, 'Привет, <a href="tg://user?id=5">Аня</a>! Прочитай правила.');
});
