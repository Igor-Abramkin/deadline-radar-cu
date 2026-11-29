import { test } from "node:test";
import assert from "node:assert/strict";
import { subscribePage } from "../src/lib/page.mjs";

test("the subscribe page points at the feed it was given", () => {
  const feed = "https://cal.example.com/sekret/deadlines.ics";
  const html = subscribePage(feed);
  assert.match(html, /sekret\/deadlines\.ics/);
  assert.match(html, /webcal:\/\/cal\.example\.com\/sekret\/deadlines\.ics/);
  assert.doesNotMatch(html, /<script/);
});
