import { test } from "node:test";
import assert from "node:assert/strict";
import { calendarRoute, feedPaths, newFeedToken } from "../src/lib/feed.mjs";

const TOKEN = "sekret-token_1";

test("without a token the old feed and page stay open", () => {
  assert.equal(calendarRoute("/deadlines.ics", null, ""), "feed");
  assert.equal(calendarRoute("/", null, ""), "page");
  assert.equal(calendarRoute("/deadlines.ics", "anything", ""), "feed");
  assert.equal(calendarRoute("/other", null, ""), null);
  assert.deepEqual(feedPaths(""), { page: "/", feed: "/deadlines.ics" });
});

test("a token locks the bare feed and accepts the path or the query", () => {
  assert.equal(calendarRoute("/deadlines.ics", null, TOKEN), null);
  assert.equal(calendarRoute("/", null, TOKEN), null);
  assert.equal(calendarRoute(`/${TOKEN}/deadlines.ics`, null, TOKEN), "feed");
  assert.equal(calendarRoute(`/${TOKEN}`, null, TOKEN), "page");
  assert.equal(calendarRoute(`/${TOKEN}/`, null, TOKEN), "page");
  assert.equal(calendarRoute("/deadlines.ics", TOKEN, TOKEN), "feed");
  assert.equal(calendarRoute("/", TOKEN, TOKEN), "page");
  assert.deepEqual(feedPaths(TOKEN), { page: `/${TOKEN}/`, feed: `/${TOKEN}/deadlines.ics` });
});

test("a wrong token and a longer prefix do not open the feed", () => {
  assert.equal(calendarRoute(`/${TOKEN}extra/deadlines.ics`, null, TOKEN), null);
  assert.equal(calendarRoute("/deadlines.ics", "nope", TOKEN), null);
  assert.equal(calendarRoute("/deadlines.ics", "sekret-token_2", TOKEN), null);
  assert.equal(calendarRoute(`/${TOKEN}/deadlines.ics/extra`, null, TOKEN), null);
  assert.equal(calendarRoute(`/${TOKEN}extra`, TOKEN, TOKEN), null);
});

test("the wizard token is url-safe and not a fixed value", () => {
  const a = newFeedToken();
  const b = newFeedToken();
  assert.match(a, /^[A-Za-z0-9_-]{20,}$/);
  assert.notEqual(a, b);
  assert.equal(calendarRoute(feedPaths(a).feed, null, a), "feed");
  assert.equal(calendarRoute(feedPaths(a).page, null, a), "page");
});
