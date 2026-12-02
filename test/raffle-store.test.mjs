import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openRaffles } from "../src/lib/raffle-store.mjs";
import { pickWinners } from "../src/lib/raffle.mjs";

function store() {
  const dir = mkdtempSync(join(tmpdir(), "raffle-"));
  return openRaffles(join(dir, "raffles.sqlite"));
}

const user = (id, name) => ({ userId: id, username: name, firstName: name, lastName: null });

test("a raffle, its participants and the draw survive a reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "raffle-"));
  const file = join(dir, "nested", "raffles.sqlite");
  const first = openRaffles(file);
  const created = first.create({
    chatId: -100,
    threadId: 7,
    prize: "AirPods",
    winnerCount: 1,
    createdBy: 42,
    endsAt: 1_700_000_000_000,
    now: 1_600_000_000_000,
  });
  assert.equal(created.status, "open");
  assert.equal(created.threadId, 7);
  first.setMessage(created.id, 55);
  assert.equal(first.join(created.id, user(1, "anya"), 1), "joined");
  assert.equal(first.join(created.id, user(1, "anya"), 2), "already");
  assert.equal(first.join(created.id, user(2, "borya"), 3), "joined");
  assert.equal(first.count(created.id), 2);
  first.close();

  const db = new Database(file);
  assert.equal(db.query("PRAGMA user_version").get().user_version, 1);
  db.close();

  const second = openRaffles(file);
  const loaded = second.findByMessage(-100, 55);
  assert.equal(loaded.prize, "AirPods");
  assert.equal(loaded.endsAt, 1_700_000_000_000);
  assert.deepEqual(second.participants(loaded.id).map((p) => p.userId), [1, 2]);
  assert.equal(second.latestOpen(-100).id, loaded.id);

  const drawn = second.finish(loaded.id, 1_700_000_000_100, (people) => pickWinners(people, 1, () => 0));
  assert.equal(drawn.fresh, true);
  assert.deepEqual(drawn.winners.map((p) => p.userId), [1]);
  const again = second.finish(loaded.id, 1_700_000_000_200, () => {
    throw new Error("must not pick again");
  });
  assert.equal(again.fresh, false);
  assert.deepEqual(again.winners.map((p) => p.userId), [1]);
  assert.equal(again.raffle.announced, false);
  second.markAnnounced(loaded.id);
  assert.equal(second.get(loaded.id).announced, true);
  assert.equal(second.join(loaded.id, user(3, "vova"), 4), "closed");
  second.close();
});

test("cancel, chat scope and a failed post leave no open raffle", () => {
  const db = store();
  const older = db.create({ chatId: "-100", prize: "Кружка", winnerCount: 1, now: 1, endsAt: null });
  const newer = db.create({ chatId: "-100", threadId: null, prize: "Плед", winnerCount: 2, now: 2, endsAt: 9 });
  db.create({ chatId: "-200", prize: "Чужой", winnerCount: 1, now: 3, endsAt: 9 });
  db.setMessage(newer.id, 8);
  assert.equal(db.latestOpen("-100").id, newer.id);
  assert.equal(db.findByMessage("-100", 8).prize, "Плед");

  assert.equal(db.cancel(newer.id).status, "cancelled");
  assert.equal(db.cancel(newer.id), null);
  assert.equal(db.latestOpen("-100").id, older.id);
  assert.equal(db.finish(newer.id, 10, () => []).raffle.status, "cancelled");

  const orphan = db.create({ chatId: "-100", prize: "Сорвалось", winnerCount: 1, now: 4 });
  db.drop(orphan.id);
  assert.equal(db.get(orphan.id), null);
  assert.equal(db.latestRelevant("-100").id, older.id);
  db.close();
});

test("pending rows are the open raffles and a draw that was not announced", () => {
  const db = store();
  const open = db.create({ chatId: "1", prize: "A", winnerCount: 1, now: 1, endsAt: 50 });
  const quiet = db.create({ chatId: "1", prize: "B", winnerCount: 1, now: 2, endsAt: null });
  const drawn = db.create({ chatId: "1", prize: "C", winnerCount: 1, now: 3, endsAt: 10 });
  db.join(drawn.id, user(5, "a"), 4);
  db.finish(drawn.id, 11, (people) => people);
  const done = db.create({ chatId: "1", prize: "D", winnerCount: 1, now: 4, endsAt: 10 });
  db.finish(done.id, 12, (people) => people);
  db.markAnnounced(done.id);
  const ids = db.listPending().map((r) => r.id);
  assert.deepEqual(ids, [open.id, quiet.id, drawn.id]);
  db.close();
});
