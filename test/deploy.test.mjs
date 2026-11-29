import { test } from "node:test";
import assert from "node:assert/strict";
import { deployGuide } from "../src/cli/deploy.mjs";

const opts = { repo: "https://github.com/example/deadline-radar-cu", bot: "radar_bot", publicUrl: "https://cal.example.com" };

test("without a token the calendar stays on the bare origin", () => {
  const local = deployGuide("local", opts);
  assert.match(local, /http:\/\/localhost:3000\./);
  assert.match(local, /https:\/\/cal\.example\.com заработает/);
  assert.doesNotMatch(local, /Секретная ссылка/);
  const panel = deployGuide("panel", opts);
  assert.match(panel, /Домен: https:\/\/cal\.example\.com, порт 3000/);
  assert.doesNotMatch(panel, /Секретная ссылка/);
});

test("a token is part of the calendar link and not of the domain", () => {
  const withToken = { ...opts, feedPath: "/testtoken/" };
  const panel = deployGuide("panel", withToken);
  assert.match(panel, /Домен: https:\/\/cal\.example\.com, порт 3000/);
  assert.match(panel, /Секретная ссылка на календарь: https:\/\/cal\.example\.com\/testtoken\//);
  const local = deployGuide("local", withToken);
  assert.match(local, /http:\/\/localhost:3000\/testtoken\//);
  assert.match(local, /https:\/\/cal\.example\.com\/testtoken\/ заработает/);
});
