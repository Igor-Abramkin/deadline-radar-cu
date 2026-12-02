import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// Raffles and who joined them, in data/raffles.sqlite. The schema is applied
// when the file opens, the same way the chat log builds its tables.
// user_version is how far MIGRATIONS has been applied, so a later change is
// another entry here and does not need a new file.

const MIGRATIONS = [
  `
  CREATE TABLE IF NOT EXISTS raffles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    thread_id INTEGER,
    message_id INTEGER,
    prize TEXT NOT NULL,
    winner_count INTEGER NOT NULL,
    created_by INTEGER,
    created_at INTEGER NOT NULL,
    ends_at INTEGER,
    status TEXT NOT NULL,
    drawn_at INTEGER,
    winner_ids TEXT,
    announced INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS raffle_participants (
    raffle_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    username TEXT,
    first_name TEXT,
    last_name TEXT,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (raffle_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS raffles_chat ON raffles (chat_id, status, id);
  CREATE INDEX IF NOT EXISTS raffles_message ON raffles (chat_id, message_id);
  `,
];

function migrate(db) {
  const current = db.query("PRAGMA user_version").get().user_version;
  for (let i = current; i < MIGRATIONS.length; i++) {
    db.exec(MIGRATIONS[i]);
    db.exec(`PRAGMA user_version = ${i + 1}`);
  }
}

function mapRaffle(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    chatId: row.chat_id,
    threadId: row.thread_id == null ? null : Number(row.thread_id),
    messageId: row.message_id == null ? null : Number(row.message_id),
    prize: row.prize,
    winnerCount: Number(row.winner_count),
    createdBy: row.created_by == null ? null : Number(row.created_by),
    createdAt: Number(row.created_at),
    endsAt: row.ends_at == null ? null : Number(row.ends_at),
    status: row.status,
    drawnAt: row.drawn_at == null ? null : Number(row.drawn_at),
    winnerIds: row.winner_ids ? JSON.parse(row.winner_ids) : [],
    announced: Boolean(row.announced),
  };
}

function mapPerson(row) {
  return {
    userId: Number(row.user_id),
    username: row.username,
    firstName: row.first_name,
    lastName: row.last_name,
    joinedAt: Number(row.joined_at),
  };
}

function orderedWinners(raffle, participants) {
  const byId = new Map(participants.map((person) => [person.userId, person]));
  return raffle.winnerIds.map((id) => byId.get(id)).filter(Boolean);
}

export function openRaffles(file) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec("PRAGMA journal_mode = WAL;");
  migrate(db);

  const insert = db.query(
    `INSERT INTO raffles (chat_id, thread_id, prize, winner_count, created_by, created_at, ends_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open')`,
  );
  const byId = db.query("SELECT * FROM raffles WHERE id = ?");
  const setMessage = db.query("UPDATE raffles SET message_id = ? WHERE id = ?");
  const removePeople = db.query("DELETE FROM raffle_participants WHERE raffle_id = ?");
  const removeRaffle = db.query("DELETE FROM raffles WHERE id = ?");
  const byMessage = db.query("SELECT * FROM raffles WHERE chat_id = ? AND message_id = ?");
  const latestOpen = db.query("SELECT * FROM raffles WHERE chat_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1");
  const latestRelevant = db.query(
    `SELECT * FROM raffles WHERE chat_id = ?
     ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'drawn' THEN 1 ELSE 2 END, id DESC
     LIMIT 1`,
  );
  const pending = db.query("SELECT * FROM raffles WHERE status = 'open' OR (status = 'drawn' AND announced = 0) ORDER BY id");
  // The WHERE keeps a tap that lands as the draw commits from joining a closed raffle.
  const insertPerson = db.query(
    `INSERT INTO raffle_participants (raffle_id, user_id, username, first_name, last_name, joined_at)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM raffles WHERE id = ? AND status = 'open')
     ON CONFLICT DO NOTHING`,
  );
  const peopleOf = db.query("SELECT * FROM raffle_participants WHERE raffle_id = ? ORDER BY joined_at, user_id");
  const countOf = db.query("SELECT COUNT(*) AS n FROM raffle_participants WHERE raffle_id = ?");
  const markDrawn = db.query("UPDATE raffles SET status = 'drawn', drawn_at = ?, winner_ids = ?, announced = 0 WHERE id = ? AND status = 'open'");
  const markAnnounced = db.query("UPDATE raffles SET announced = 1 WHERE id = ?");
  const cancelOpen = db.query("UPDATE raffles SET status = 'cancelled' WHERE id = ? AND status = 'open'");

  const joinTx = db.transaction((id, user, now) => {
    const res = insertPerson.run(id, user.userId, user.username ?? null, user.firstName ?? "", user.lastName ?? null, now, id);
    if (res.changes === 1) return "joined";
    const row = byId.get(id);
    if (!row) return "missing";
    if (row.status !== "open") return "closed";
    return "already";
  });

  const finishTx = db.transaction((id, now, pick) => {
    const row = byId.get(id);
    if (!row) return null;
    const raffle = mapRaffle(row);
    const participants = peopleOf.all(id).map(mapPerson);
    if (raffle.status === "cancelled") return { raffle, participants, winners: [], fresh: false };
    if (raffle.status === "drawn") return { raffle, participants, winners: orderedWinners(raffle, participants), fresh: false };
    const winners = pick(participants, raffle.winnerCount);
    const ids = winners.map((winner) => winner.userId);
    // Only the open row is claimed. A second draw in the same moment sees "drawn".
    const claimed = markDrawn.run(now, JSON.stringify(ids), id);
    if (claimed.changes !== 1) {
      const again = mapRaffle(byId.get(id));
      return { raffle: again, participants, winners: orderedWinners(again, participants), fresh: false };
    }
    const drawn = { ...raffle, status: "drawn", drawnAt: now, winnerIds: ids, announced: false };
    return { raffle: drawn, participants, winners, fresh: true };
  });

  return {
    create(input) {
      const res = insert.run(
        String(input.chatId),
        input.threadId ?? null,
        input.prize,
        input.winnerCount,
        input.createdBy ?? null,
        input.now,
        input.endsAt ?? null,
      );
      return mapRaffle(byId.get(Number(res.lastInsertRowid)));
    },
    setMessage(id, messageId) {
      setMessage.run(messageId, id);
      return mapRaffle(byId.get(id));
    },
    drop(id) {
      removePeople.run(id);
      removeRaffle.run(id);
    },
    get: (id) => mapRaffle(byId.get(id)),
    findByMessage: (chatId, messageId) => mapRaffle(byMessage.get(String(chatId), messageId)),
    latestOpen: (chatId) => mapRaffle(latestOpen.get(String(chatId))),
    // Prefer an open raffle, then the newest finished one, so /raffle_participants
    // after the draw still has a list to show.
    latestRelevant: (chatId) => mapRaffle(latestRelevant.get(String(chatId))),
    listPending: () => pending.all().map(mapRaffle),
    join: (id, user, now) => (joinTx.immediate ?? joinTx)(id, user, now),
    participants: (id) => peopleOf.all(id).map(mapPerson),
    count: (id) => countOf.get(id).n,
    finish: (id, now, pick) => (finishTx.immediate ?? finishTx)(id, now, pick),
    markAnnounced(id) {
      markAnnounced.run(id);
    },
    cancel(id) {
      if (cancelOpen.run(id).changes !== 1) return null;
      return mapRaffle(byId.get(id));
    },
    close: () => db.close(),
  };
}
