import { test } from "node:test";
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import {
  RAFFLE_EDIT_GAP_MS,
  RAFFLE_HELP,
  classifyPending,
  editDelay,
  formatParticipantList,
  formatRaffle,
  formatWinners,
  joinCallback,
  mention,
  parseRaffle,
  pickWinners,
  raffleErrorText,
  raffleKeyboard,
  raffleReply,
  timeoutDelay,
} from "../src/lib/raffle.mjs";

const TZ = "Europe/Moscow";
// 2026-12-02 12:00 in Moscow.
const NOW = Date.parse("2026-12-02T09:00:00.000Z");
const person = (id, extra = {}) => ({ userId: id, username: null, firstName: `Имя${id}`, lastName: null, ...extra });

test("the documented command parses prize, winners and a duration", () => {
  const parsed = parseRaffle("AirPods | winners=2 | ends=2h", NOW, TZ);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.prize, "AirPods");
  assert.equal(parsed.winnerCount, 2);
  assert.equal(parsed.endsAt, NOW + 2 * 3_600_000);
});

test("russian keys and a prize with no end", () => {
  const parsed = parseRaffle("Наушники | победителей=3 | до=30м", NOW, TZ);
  assert.deepEqual(
    { prize: parsed.prize, winnerCount: parsed.winnerCount, endsAt: parsed.endsAt },
    { prize: "Наушники", winnerCount: 3, endsAt: NOW + 30 * 60_000 },
  );
  const open = parseRaffle("  Кружка  ", NOW, TZ);
  assert.equal(open.ok, true);
  assert.equal(open.winnerCount, 1);
  assert.equal(open.endsAt, null);
});

test("a clock time uses Moscow and rolls to tomorrow once it has passed", () => {
  assert.equal(parseRaffle("Приз | ends=18:30", NOW, TZ).endsAt, Date.parse("2026-12-02T15:30:00.000Z"));
  assert.equal(parseRaffle("Приз | ends=11:00", NOW, TZ).endsAt, Date.parse("2026-12-03T08:00:00.000Z"));
  assert.equal(parseRaffle("Приз | ends=02.12 18:30", NOW, TZ).endsAt, Date.parse("2026-12-02T15:30:00.000Z"));
  assert.equal(parseRaffle("Приз | ends=03.12.2026 18:30", NOW, TZ).endsAt, Date.parse("2026-12-03T15:30:00.000Z"));
  assert.equal(parseRaffle("Приз | ends=2026-12-03 18:30", NOW, TZ).endsAt, Date.parse("2026-12-03T15:30:00.000Z"));
  assert.equal(parseRaffle("Приз | ends=02.12 10:00", NOW, TZ).error, "past");
});

test("bad raffle commands explain what to fix", () => {
  assert.equal(parseRaffle("", NOW, TZ).error, "usage");
  assert.equal(parseRaffle("winners=2", NOW, TZ).error, "usage");
  assert.equal(parseRaffle("Приз | foo=1", NOW, TZ).error, "usage");
  assert.equal(parseRaffle("Приз | winners=0", NOW, TZ).error, "winners");
  assert.equal(parseRaffle("Приз | winners=101", NOW, TZ).error, "winners");
  assert.equal(parseRaffle("Приз | ends=0m", NOW, TZ).error, "ends");
  assert.equal(parseRaffle("Приз | ends=400d", NOW, TZ).error, "long");
  assert.equal(parseRaffle("Приз | ends=31.02 10:00", NOW, TZ).error, "ends");
  assert.match(raffleErrorText("usage"), /\/raffle приз \| winners=2 \| ends=2h/);
  assert.match(RAFFLE_HELP.join("\n"), /\/raffle AirPods \| winners=2 \| ends=2h/);
});

test("pickWinners takes each person at most once and leaves the input alone", () => {
  const people = [1, 2, 3, 4, 5].map(person);
  const winners = pickWinners(people, 3, () => 0);
  assert.deepEqual(winners.map((p) => p.userId), [1, 2, 3]);
  assert.equal(people.length, 5);

  const all = pickWinners(people, 9, () => 0);
  assert.deepEqual(all.map((p) => p.userId), [1, 2, 3, 4, 5]);
  assert.deepEqual(pickWinners([], 2, () => 0), []);

  let calls = 0;
  pickWinners([], 4, () => {
    calls += 1;
    return 0;
  });
  assert.equal(calls, 0);
});

test("the default draw uses crypto.randomInt and can return every seat", () => {
  const people = [person(1), person(2)];
  const seen = new Set();
  for (let i = 0; i < 30; i++) seen.add(pickWinners(people, 1)[0].userId);
  assert.deepEqual([...seen].sort(), [1, 2]);
  const once = pickWinners([person(7)], 1);
  assert.equal(once[0].userId, 7);
  assert.equal(pickWinners(people, 2).length, 2);
  assert.equal(typeof randomInt, "function");
});

test("messages name winners, and a short list does not invent extra ones", () => {
  const raffle = { prize: "<AirPods>", winnerCount: 2, endsAt: null, status: "open", winnerIds: [] };
  const open = formatRaffle(raffle, 0);
  assert.match(open, /&lt;AirPods&gt;/);
  assert.match(open, /2 победителя/);
  assert.match(open, /0 участников/);
  assert.match(open, /Нажми кнопку ниже/);
  assert.match(formatRaffle({ ...raffle, status: "drawn" }, 2), /Итог подведён/);
  assert.match(formatRaffle({ ...raffle, status: "cancelled" }, 2), /отменён/);

  const anya = person(10, { username: "anya", firstName: "Аня" });
  const borya = person(11, { username: null, firstName: "Боря<script>", lastName: "Петров" });
  assert.equal(mention(anya), "@anya");
  assert.equal(mention(borya), '<a href="tg://user?id=11">Боря&lt;script&gt; Петров</a>');

  const won = formatWinners({ ...raffle, winnerCount: 1 }, [anya], 4);
  assert.match(won, /Победитель:\n1\. @anya/);
  assert.match(won, /4 участника/);
  const both = formatWinners(raffle, [anya, borya], 2);
  assert.match(both, /Победители:/);
  assert.match(both, /tg:\/\/user\?id=11/);
  assert.match(formatWinners(raffle, [], 0), /Никто не участвовал, победителя нет/);
  assert.match(formatWinners({ ...raffle, winnerCount: 3 }, [anya, borya], 2), /меньше, чем призов \(2 из 3\)/);
});

test("the participant list keeps ids and does not mention anyone", () => {
  const raffle = { prize: "Кружка", winnerIds: [2] };
  const text = formatParticipantList(raffle, [
    person(1, { username: "anya", firstName: "Аня" }),
    person(2, { firstName: "Боря" }),
  ]);
  assert.match(text, /1\. Аня, anya · <code>1<\/code>/);
  assert.match(text, /2\. Боря · <code>2<\/code> · победитель/);
  assert.doesNotMatch(text, /@/);
  assert.match(formatParticipantList(raffle, []), /пока никого/);
});

test("the join button and the forum reply rule", () => {
  assert.equal(raffleKeyboard(4).inline_keyboard[0][0].text, "Участвовать 🎁");
  assert.equal(joinCallback(4), "raffle:join:4");
  assert.equal(raffleReply({ reply_to_message: { message_id: 9, forum_topic_created: { name: "Общее" } } }), null);
  assert.equal(raffleReply({ reply_to_message: { message_id: 9 } }).message_id, 9);
  assert.equal(raffleReply({}), null);
});

test("boot classification and timer delays", () => {
  const rows = [
    { id: 1, status: "open", endsAt: NOW - 1, announced: false },
    { id: 2, status: "open", endsAt: NOW + 5_000, announced: false },
    { id: 3, status: "open", endsAt: null, announced: false },
    { id: 4, status: "drawn", endsAt: NOW - 10, announced: false },
    { id: 5, status: "drawn", endsAt: NOW - 10, announced: true },
    { id: 6, status: "cancelled", endsAt: NOW - 10, announced: false },
  ];
  const plan = classifyPending(rows, NOW);
  assert.deepEqual(plan.due.map((r) => r.id), [1]);
  assert.deepEqual(plan.waiting.map((r) => r.id), [2]);
  assert.deepEqual(plan.unannounced.map((r) => r.id), [4]);

  assert.equal(timeoutDelay(NOW + 1_000, NOW), 1_000);
  assert.equal(timeoutDelay(NOW - 1, NOW), 0);
  assert.equal(timeoutDelay(NOW + 40 * 86_400_000, NOW), 2_147_483_647);
  assert.equal(editDelay(0, NOW), 0);
  assert.equal(editDelay(NOW, NOW + 1_000), RAFFLE_EDIT_GAP_MS - 1_000);
  assert.equal(editDelay(NOW, NOW + RAFFLE_EDIT_GAP_MS), 0);
});
