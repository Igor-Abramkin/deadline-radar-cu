import { test } from "node:test";
import assert from "node:assert/strict";
import { guardCommand } from "../src/lib/guard.mjs";

const cfg = { chatId: "-100", threadId: "265", botUsername: "radar_bot", groupCooldownMs: 3_600_000, privateCooldownMs: 30_000, ownerId: "42" };
const group = (text, threadId, now = 0) => ({ text, chatId: -100, chatType: "supergroup", threadId, userId: 1, now });
const dm = (text, userId, now = 0) => ({ text, chatId: userId, chatType: "private", userId, now });

test("group command from any topic runs and is removed", () => {
  assert.deepEqual(guardCommand(group("/deadlines", 265), new Map(), cfg), { command: "deadlines", remove: true, run: true });
  assert.deepEqual(guardCommand(group("/deadlines", 7), new Map(), cfg), { command: "deadlines", remove: true, run: true });
  assert.deepEqual(guardCommand(group("/help@radar_bot", undefined), new Map(), cfg), { command: "help", remove: true, run: true });
});

test("group repeats within cooldown are removed and ignored, from any user", () => {
  const last = new Map();
  guardCommand(group("/deadlines", 265, 0), last, cfg);
  assert.deepEqual(guardCommand({ ...group("/deadlines", 7, 3_599_000), userId: 2 }, last, cfg), { command: "deadlines", remove: true, run: false });
  assert.equal(guardCommand(group("/deadlines", 7, 3_600_000), last, cfg).run, true);
});

test("cooldown is per command", () => {
  const last = new Map();
  guardCommand(group("/deadlines", 265, 0), last, cfg);
  assert.equal(guardCommand(group("/help", 265, 1000), last, cfg).run, true);
});

test("private cooldown is per user and shorter", () => {
  const last = new Map();
  guardCommand(dm("/deadlines", 1, 0), last, cfg);
  assert.deepEqual(guardCommand(dm("/deadlines", 1, 10_000), last, cfg), { command: "deadlines", remove: false, run: false });
  assert.equal(guardCommand(dm("/deadlines", 2, 10_000), last, cfg).run, true);
  assert.equal(guardCommand(dm("/deadlines", 1, 30_000), last, cfg).run, true);
});

test("session is removed in the group, even in the topic, and never runs there", () => {
  assert.deepEqual(guardCommand(group("/session abc", 265), new Map(), cfg), { command: "session", remove: true, run: false });
  assert.deepEqual(guardCommand(dm("/session abc", 42), new Map(), cfg), { command: "session", remove: false, run: true });
  assert.deepEqual(guardCommand(dm("/session abc", 1), new Map(), cfg), { command: "session", remove: false, run: false });
});

test("summary always runs, for everyone: it keeps its own limit", () => {
  const last = new Map();
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(guardCommand({ ...group("/summary 24h", 7, i), userId: i }, last, cfg), { command: "summary", remove: true, run: true });
    assert.deepEqual(guardCommand(dm("/summary", 1, i), last, cfg), { command: "summary", remove: false, run: true });
  }
});

test("other bots' commands and plain text are ignored", () => {
  assert.equal(guardCommand(group("/deadlines@other_bot", 7), new Map(), cfg), null);
  assert.equal(guardCommand(group("/poll", 7), new Map(), cfg), null);
  assert.equal(guardCommand(group("привет", 7), new Map(), cfg), null);
});

test("owner has no cooldown and doesn't use up the group's", () => {
  const last = new Map();
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(guardCommand({ ...group("/deadlines", 7, i), userId: 42 }, last, cfg), { command: "deadlines", remove: true, run: true });
  }
  assert.equal(guardCommand(group("/deadlines", 7, 10), last, cfg).run, true);
  assert.equal(guardCommand({ ...dm("/deadlines", 42, 11) }, last, cfg).run, true);
  assert.equal(guardCommand({ ...dm("/deadlines", 42, 12) }, last, cfg).run, true);
});

test("chatid is owner-only", () => {
  assert.deepEqual(guardCommand(group("/chatid", 7), new Map(), cfg), { command: "chatid", remove: true, run: false });
  assert.deepEqual(guardCommand(dm("/chatid", 1), new Map(), cfg), { command: "chatid", remove: false, run: false });
  assert.deepEqual(guardCommand({ ...group("/chatid", 7), userId: 42 }, new Map(), cfg), { command: "chatid", remove: true, run: true });
});

const other = (text, userId = 1) => ({ text, chatId: -200, chatType: "supergroup", threadId: 1, userId, now: 0 });

test("deadlines, help and remind do nothing in a different group", () => {
  assert.deepEqual(guardCommand(other("/deadlines"), new Map(), cfg), { command: "deadlines", remove: false, run: false });
  assert.deepEqual(guardCommand(other("/help"), new Map(), cfg), { command: "help", remove: false, run: false });
  assert.deepEqual(guardCommand(other("/start"), new Map(), cfg), { command: "start", remove: false, run: false });
  assert.deepEqual(guardCommand(other("/remind on"), new Map(), cfg), { command: "remind", remove: false, run: false });
  assert.deepEqual(guardCommand(other("/summary"), new Map(), cfg), { command: "summary", remove: false, run: false });
  assert.deepEqual(guardCommand(other("/chatid", 42), new Map(), cfg), { command: "chatid", remove: false, run: true });
  assert.deepEqual(guardCommand(other("/chatid"), new Map(), cfg), { command: "chatid", remove: false, run: false });
});

test("remind always runs, in the group and in a private chat", () => {
  const last = new Map();
  assert.deepEqual(guardCommand(group("/remind on", 7), last, cfg), { command: "remind", remove: true, run: true });
  assert.deepEqual(guardCommand(group("/remind off", 7, 1), last, cfg), { command: "remind", remove: true, run: true });
  assert.deepEqual(guardCommand(dm("/remind", 1), last, cfg), { command: "remind", remove: false, run: true });
});

test("raffle commands run only in the configured group, with no cooldown", () => {
  const last = new Map();
  for (const command of ["/raffle AirPods | winners=2 | ends=2h", "/draw", "/cancelraffle", "/raffle_participants"]) {
    assert.deepEqual(guardCommand(group(command, 7, 0), last, cfg), {
      command: command.slice(1).split(" ")[0],
      remove: true,
      run: true,
    });
    assert.equal(guardCommand({ ...group(command, 7, 1), userId: 2 }, last, cfg).run, true);
  }
  assert.deepEqual(guardCommand(dm("/raffle AirPods", 42), new Map(), cfg), { command: "raffle", remove: false, run: false });
  assert.deepEqual(guardCommand(other("/draw"), new Map(), cfg), { command: "draw", remove: false, run: false });
  assert.equal(guardCommand(group("/draw@other_bot", 7), new Map(), cfg), null);
  assert.equal(guardCommand(group("/raffle@radar_bot приз", 9), new Map(), cfg).run, true);
});

test("with no configured group, commands still run", () => {
  const open = { ...cfg, chatId: "" };
  assert.equal(guardCommand(other("/deadlines"), new Map(), open).run, true);
  assert.equal(guardCommand(other("/help"), new Map(), open).run, true);
});
