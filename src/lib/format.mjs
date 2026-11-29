const TZ = process.env.TZ_DISPLAY || "Europe/Moscow";

const dateFmt = new Intl.DateTimeFormat("ru-RU", {
  timeZone: TZ,
  weekday: "short",
  day: "numeric",
  month: "long",
  hour: "2-digit",
  minute: "2-digit",
});

const timeFmt = new Intl.DateTimeFormat("ru-RU", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });

export const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const formatDate = (iso) => dateFmt.format(new Date(iso));

export const formatTime = (ms) => timeFmt.format(new Date(ms));

export function formatLeft(iso, now = Date.now()) {
  const hours = (Date.parse(iso) - now) / 3_600_000;
  if (hours < 1) return `через ${Math.max(1, Math.round(hours * 60))} мин`;
  if (hours < 48) return `через ${Math.round(hours)} ч`;
  return `через ${Math.round(hours / 24)} дн`;
}

export function formatTask(t, now) {
  return [
    `<b><a href="${t.url}">${escape(t.name)}</a></b>`,
    `${escape(t.course)}`,
    `⏰ ${formatDate(t.deadline)} · ${formatLeft(t.deadline, now)}`,
  ].join("\n");
}

export const formatList = (tasks, now) => tasks.map((t) => formatTask(t, now)).join("\n\n");

// The word only. 1 день, 2 дня, 5 дней, 11 дней, 21 день.
function pluralForm(n, [one, few, many]) {
  const abs = Math.abs(Math.trunc(n));
  const tens = abs % 100;
  const units = abs % 10;
  if (tens >= 11 && tens <= 14) return many;
  if (units === 1) return one;
  return units >= 2 && units <= 4 ? few : many;
}

// Header of a REMIND_HOURS post. 24h stays "завтра"; two days and more
// decline день/дня/дней, so 120h is "5 дней" and not "5 дня".
export function reminderTitle(hours) {
  if (hours >= 48) {
    const days = Math.round(hours / 24);
    return `📅 Через ${days} ${pluralForm(days, ["день", "дня", "дней"])} дедлайн`;
  }
  if (hours >= 24) return "⚠️ Дедлайн завтра";
  return `🔥 Дедлайн через ${hours} ч`;
}
