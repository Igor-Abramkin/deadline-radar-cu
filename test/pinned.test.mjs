import { test } from "node:test";
import assert from "node:assert/strict";
import { editOutcome, refreshPinnedSummary } from "../src/lib/pinned.mjs";

test("edit errors that will not go away mean the summary has to be replaced", () => {
  assert.equal(editOutcome("Bad Request: message is not modified"), "ok");
  assert.equal(editOutcome(undefined), "ok");
  assert.equal(editOutcome("Bad Request: message can't be edited"), "replace");
  assert.equal(editOutcome("Bad Request: message to edit not found"), "replace");
  assert.equal(editOutcome("Network error"), "retry");
  assert.equal(editOutcome("Too Many Requests: retry after 5"), "retry");
});

test("a summary Telegram will not edit is reposted, pinned and the old one dropped", async () => {
  const calls = [];
  const id = await refreshPinnedSummary({
    messageId: 10,
    text: "fresh",
    edit: async (messageId) => {
      calls.push(["edit", messageId]);
      return "replace";
    },
    post: async (text) => {
      calls.push(["post", text]);
      return 11;
    },
    pin: async (fresh, previous) => calls.push(["pin", fresh, previous]),
    drop: async (previous) => calls.push(["drop", previous]),
  });
  assert.equal(id, 11);
  assert.deepEqual(calls, [
    ["edit", 10],
    ["post", "fresh"],
    ["pin", 11, 10],
    ["drop", 10],
  ]);
});

test("a transient edit failure keeps the same pinned message", async () => {
  const calls = [];
  const id = await refreshPinnedSummary({
    messageId: 10,
    text: "fresh",
    edit: async () => {
      calls.push("edit");
      return "retry";
    },
    post: async () => calls.push("post"),
    pin: async () => calls.push("pin"),
    drop: async () => calls.push("drop"),
  });
  assert.equal(id, 10);
  assert.deepEqual(calls, ["edit"]);
});

test("an edit that lands does not post another summary", async () => {
  let posted = false;
  const id = await refreshPinnedSummary({
    messageId: 10,
    text: "same",
    edit: async () => "ok",
    post: async () => {
      posted = true;
    },
    pin: async () => {},
    drop: async () => {},
  });
  assert.equal(id, 10);
  assert.equal(posted, false);
});

test("with no pinned message yet, nothing is posted", async () => {
  let posted = false;
  const id = await refreshPinnedSummary({
    messageId: null,
    text: "fresh",
    edit: async () => "replace",
    post: async () => {
      posted = true;
    },
    pin: async () => {},
    drop: async () => {},
  });
  assert.equal(id, null);
  assert.equal(posted, false);
});
