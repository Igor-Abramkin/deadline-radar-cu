import { randomInt } from "node:crypto";
import { plural } from "./contest.mjs";
import { escape, formatDate } from "./format.mjs";

// `/raffle AirPods | winners=2 | ends=2h`
// The prize is everything before the first `|`. Further pieces are
// `winners=` and `ends=` (or the Russian names below). A raffle with no
// `ends` stays open until an admin sends /draw.

const KEYS = {
  winners: "winners",
  winner: "winners",
  победителей: "winners",
  победителя: "winners",
  ends: "ends",
  end: "ends",
  до: "ends",
  конец: "ends",
};

const UNITS = {
  m: 60_000,
  min: 60_000,
  м: 60_000,
  мин: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  ч: 3_600_000,
  час: 3_600_000,
  часа: 3_600_000,
  часов: 3_600_000,
  d: 86_400_000,
  д: 86_400_000,
  дн: 86_400_000,
  дня: 86_400_000,
  дней: 86_400_000,
};

const MAX_PRIZE = 300;
const MAX_WINNERS = 100;
const MAX_ENDS_MS = 366 * 86_400_000;
const PARAM = /^[\p{L}_]+\s*=/u;

// setTimeout cannot wait longer than 2^31-1 ms. A longer raffle is armed in
// chunks of this length.
export const MAX_TIMEOUT_MS = 2_147_483_647;
// An edit is a message for Telegram's rate limit. Joins update one counter,
// so the message is rewritten at most this often and always shows the latest count.
export const RAFFLE_EDIT_GAP_MS = 4_000;

const zoneLabel = (timeZone) => process.env.TZ_DISPLAY || timeZone || "Europe/Moscow";

function partsInZone(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const bag = {};
  for (const part of fmt.formatToParts(new Date(ms))) bag[part.type] = part.value;
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour: Number(bag.hour) % 24,
    minute: Number(bag.minute),
    second: Number(bag.second),
  };
}

// Milliseconds to add to UTC to get the clock in `timeZone` at instant `ms`.
function zoneOffset(ms, timeZone) {
  const p = partsInZone(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
}

function zonedStamp(year, month, day, hour, minute, timeZone) {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute);
  return utcGuess - zoneOffset(utcGuess - zoneOffset(utcGuess, timeZone), timeZone);
}

function addDays(year, month, day, n) {
  const t = new Date(Date.UTC(year, month - 1, day + n));
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

function validDate(year, month, day, hour, minute) {
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

function parseWinners(value) {
  if (!/^\d{1,3}$/.test(value)) return null;
  const n = Number(value);
  if (n < 1 || n > MAX_WINNERS) return null;
  return n;
}

// A number of milliseconds, or an error name: "ends", "past", "long".
function parseEnds(value, now, timeZone) {
  const duration = value.match(/^(\d{1,4})\s*([a-zа-яё.]+)$/i);
  if (duration) {
    const unit = UNITS[duration[2].toLowerCase().replace(/\.$/, "")];
    if (!unit) return "ends";
    const n = Number(duration[1]);
    if (n < 1) return "ends";
    const ms = n * unit;
    if (ms > MAX_ENDS_MS) return "long";
    return now + ms;
  }

  const clock = value.match(/^(\d{1,2}):(\d{2})$/);
  if (clock) {
    const hour = Number(clock[1]);
    const minute = Number(clock[2]);
    if (hour > 23 || minute > 59) return "ends";
    const today = partsInZone(now, timeZone);
    let stamp = zonedStamp(today.year, today.month, today.day, hour, minute, timeZone);
    if (stamp <= now) {
      const next = addDays(today.year, today.month, today.day, 1);
      stamp = zonedStamp(next.year, next.month, next.day, hour, minute, timeZone);
    }
    return stamp;
  }

  const iso = value.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/);
  const ru = value.match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{2}|\d{4}))?\s+(\d{1,2}):(\d{2})$/);
  let year;
  let month;
  let day;
  let hour;
  let minute;
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
    hour = Number(iso[4]);
    minute = Number(iso[5]);
  } else if (ru) {
    day = Number(ru[1]);
    month = Number(ru[2]);
    year = ru[3] ? Number(ru[3]) : partsInZone(now, timeZone).year;
    if (year < 100) year += 2000;
    hour = Number(ru[4]);
    minute = Number(ru[5]);
  } else {
    return "ends";
  }
  if (!validDate(year, month, day, hour, minute)) return "ends";
  const stamp = zonedStamp(year, month, day, hour, minute, timeZone);
  if (stamp <= now) return "past";
  if (stamp - now > MAX_ENDS_MS) return "long";
  return stamp;
}

export function parseRaffle(arg, now = Date.now(), timeZone = zoneLabel()) {
  const raw = (arg ?? "").trim();
  if (!raw) return { ok: false, error: "usage" };
  const segments = raw
    .split("|")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!segments.length) return { ok: false, error: "usage" };

  const prize = segments[0];
  if (PARAM.test(prize)) return { ok: false, error: "usage" };
  if (prize.length > MAX_PRIZE) return { ok: false, error: "prize" };

  let winnerCount = 1;
  let endsAt = null;
  let seenWinners = false;
  let seenEnds = false;
  for (const segment of segments.slice(1)) {
    const match = segment.match(/^([\p{L}_]+)\s*=\s*(.*)$/u);
    if (!match) return { ok: false, error: "usage" };
    const key = KEYS[match[1].toLowerCase()];
    if (!key) return { ok: false, error: "usage" };
    const value = match[2].trim();
    if (key === "winners") {
      if (seenWinners) return { ok: false, error: "usage" };
      seenWinners = true;
      const parsed = parseWinners(value);
      if (parsed == null) return { ok: false, error: "winners" };
      winnerCount = parsed;
    } else {
      if (seenEnds) return { ok: false, error: "usage" };
      seenEnds = true;
      const parsed = parseEnds(value, now, timeZone);
      if (typeof parsed === "string") return { ok: false, error: parsed };
      endsAt = parsed;
    }
  }
  return { ok: true, prize, winnerCount, endsAt };
}

export function raffleErrorText(error) {
  if (error === "winners") return `Число победителей: winners= от 1 до ${MAX_WINNERS}.`;
  if (error === "past") return "Это время уже прошло. Укажи будущее: ends=2h или ends=18:30.";
  if (error === "long") return "Розыгрыш можно поставить максимум на год: ends=365d.";
  if (error === "prize") return `Приз слишком длинный. Уложись в ${MAX_PRIZE} символов.`;
  if (error === "ends") return "Не понял срок. Примеры: ends=2h, ends=30m, ends=1d, ends=18:30, ends=03.12 18:30.";
  return [
    "Формат: /raffle приз | winners=2 | ends=2h",
    "Без winners победитель один. Без ends итог по команде /draw.",
    "Срок: 30m, 2h, 1d или время 18:30. По-русски: победителей=2, до=2ч.",
  ].join("\n");
}

export const RAFFLE_HELP = [
  "Розыгрыш запускает администратор чата:",
  "/raffle AirPods — один победитель, итог по команде /draw.",
  "/raffle AirPods | winners=2 | ends=2h — два победителя через 2 часа.",
  "Срок ещё можно задать как ends=30m, ends=1d или ends=18:30. Если это время сегодня уже прошло, итог будет завтра. По-русски: победителей=2, до=2ч.",
  "/draw подводит итог: ответом на сообщение розыгрыша или для последнего в чате. /cancelraffle отменяет. /raffle_participants показывает, кто участвует.",
];

// In a forum topic every message carries reply_to_message pointing at the
// topic itself. That is not a reply to the raffle.
export function raffleReply(msg) {
  const reply = msg?.reply_to_message;
  if (!reply || reply.forum_topic_created) return null;
  return reply;
}

// `random(n)` returns an integer in [0, n). The default is crypto.randomInt,
// which is unbiased. People already chosen are removed, so nobody wins twice.
export function pickWinners(participants, count, random = randomInt) {
  const pool = participants.slice();
  const n = Math.min(Math.max(0, count) | 0, pool.length);
  const winners = [];
  for (let i = 0; i < n; i++) {
    const at = random(pool.length);
    winners.push(pool.splice(at, 1)[0]);
  }
  return winners;
}

export function mention(user) {
  if (user.username) return `@${escape(user.username)}`;
  const name = [user.firstName, user.lastName].filter(Boolean).join(" ") || "участник";
  return `<a href="tg://user?id=${Number(user.userId)}">${escape(name)}</a>`;
}

export function formatRaffle(raffle, count) {
  const when = raffle.endsAt ? `Итог ${formatDate(new Date(raffle.endsAt).toISOString())}.` : "Итог по команде /draw.";
  const lines = [
    "🎁 <b>Розыгрыш</b>",
    "",
    `Приз: <b>${escape(raffle.prize)}</b>`,
    `${plural(raffle.winnerCount, ["победитель", "победителя", "победителей"])}.`,
    when,
    `${plural(count, ["участник", "участника", "участников"])}.`,
  ];
  if (raffle.status === "open") lines.push("", "Нажми кнопку ниже, чтобы участвовать.");
  else if (raffle.status === "cancelled") lines.push("", "Розыгрыш отменён.");
  else if (raffle.status === "drawn") lines.push("", "Итог подведён.");
  return lines.join("\n");
}

export function formatWinners(raffle, winners, participantCount) {
  const head = ["🏆 <b>Итоги розыгрыша</b>", "", `Приз: <b>${escape(raffle.prize)}</b>`];
  if (!participantCount || !winners.length) {
    return [...head, "", "Никто не участвовал, победителя нет."].join("\n");
  }
  const lines = winners.map((winner, i) => `${i + 1}. ${mention(winner)}`);
  const intro =
    participantCount < raffle.winnerCount
      ? `Участников меньше, чем призов (${participantCount} из ${raffle.winnerCount}). Победили все:`
      : winners.length === 1
        ? "Победитель:"
        : "Победители:";
  return [...head, "", intro, ...lines, "", `Всего ${plural(participantCount, ["участник", "участника", "участников"])}.`].join("\n");
}

// Names and ids, without @, so reading the list does not ping the chat.
function personLabel(person) {
  const name = escape([person.firstName, person.lastName].filter(Boolean).join(" ") || "без имени");
  const login = person.username ? `, ${escape(person.username)}` : "";
  return `${name}${login} · <code>${Number(person.userId)}</code>`;
}

export function formatParticipantList(raffle, people) {
  const title = `Участники розыгрыша «${escape(raffle.prize)}»`;
  if (!people.length) return `${title}: пока никого.`;
  const won = new Set(raffle.winnerIds ?? []);
  const lines = people.map((person, i) => `${i + 1}. ${personLabel(person)}${won.has(person.userId) ? " · победитель" : ""}`);
  return [`${title} (${people.length}):`, "", ...lines].join("\n");
}

export const joinCallback = (id) => `raffle:join:${id}`;

export function raffleKeyboard(id) {
  return { inline_keyboard: [[{ text: "Участвовать 🎁", callback_data: joinCallback(id) }]] };
}

// What to do with rows loaded on boot. Open raffles with no end wait for /draw.
export function classifyPending(rows, now) {
  const due = [];
  const waiting = [];
  const unannounced = [];
  for (const raffle of rows) {
    if (raffle.status === "drawn" && !raffle.announced) unannounced.push(raffle);
    else if (raffle.status === "open" && raffle.endsAt != null && raffle.endsAt <= now) due.push(raffle);
    else if (raffle.status === "open" && raffle.endsAt != null) waiting.push(raffle);
  }
  return { due, waiting, unannounced };
}

export function timeoutDelay(endsAt, now, max = MAX_TIMEOUT_MS) {
  return Math.min(Math.max(0, endsAt - now), max);
}

export function editDelay(lastAt, now, gap = RAFFLE_EDIT_GAP_MS) {
  if (!lastAt) return 0;
  return Math.max(0, lastAt + gap - now);
}
