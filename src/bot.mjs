import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Api, Bot, GrammyError, InputFile } from "grammy";
import { autoRetry } from "@grammyjs/auto-retry";
import { SessionExpiredError, getMe, getTasks, setCookie } from "./lib/lms.mjs";
import { loadState, saveState } from "./lib/store.mjs";
import { diff } from "./lib/diff.mjs";
import { guardCommand } from "./lib/guard.mjs";
import { escape, formatDate, formatLeft, formatList, formatTask, formatTime, reminderTitle } from "./lib/format.mjs";
import { editOutcome, refreshPinnedSummary } from "./lib/pinned.mjs";
import { calendarRoute, feedPaths } from "./lib/feed.mjs";
import { welcomeMessage } from "./lib/welcome.mjs";
import { applyReminderAction, loadReminders, parseRemind, saveReminders } from "./lib/reminders.mjs";
import { contestEvent, formatReminder, formatResult, winners } from "./lib/contest.mjs";
import { screenshot } from "./lib/screenshot.mjs";
import { deadlinesCalendar } from "./lib/ical.mjs";
import { subscribePage } from "./lib/page.mjs";
import { dayKey, diffSchedule, formatChanges, formatDay, localTime, parseSchedule } from "./lib/schedule.mjs";
import { downloadMedia, findMediaLink, findMediaUrl, formatCaption, updateYtDlp } from "./lib/media.mjs";
import { cachedResult, failedCaption, inlineCaption, inputMedia, pendingCaption, storedItem } from "./lib/inline.mjs";
import { queue } from "./lib/queue.mjs";
import { openLog, toEntry, topicOf } from "./lib/chatlog.mjs";
import { buildTranscript, countMessages, parseWindow, renderSummary, splitMessage, summarize, windowLabel, windowSpec } from "./lib/summary.mjs";
import {
  RAFFLE_EDIT_GAP_MS,
  RAFFLE_HELP,
  classifyPending,
  editDelay,
  formatParticipantList,
  formatRaffle,
  formatWinners,
  parseRaffle,
  pickWinners,
  raffleErrorText,
  raffleKeyboard,
  raffleReply,
  timeoutDelay,
} from "./lib/raffle.mjs";
import { openRaffles } from "./lib/raffle-store.mjs";

const { BOT_TOKEN, CHAT_ID, OWNER_ID, THREAD_ID, SCHEDULE_ICS_URL, SCHEDULE_THREAD_ID, VIDEO_THREAD_ID } = process.env;
if (!BOT_TOKEN) throw new Error("BOT_TOKEN is not set in .env");

const REMIND_HOURS = (process.env.REMIND_HOURS || "72,24,3").split(",").map(Number);
const POLL_MINUTES = Number(process.env.POLL_MINUTES || 30);
const LIST_DAYS = Number(process.env.LIST_DAYS || 14);
const GROUP_COOLDOWN_SEC = Number(process.env.GROUP_COOLDOWN_SEC || 3600);
const PRIVATE_COOLDOWN_SEC = Number(process.env.PRIVATE_COOLDOWN_SEC || 30);
const EXCLUDE = process.env.EXCLUDE_COURSES ? new RegExp(process.env.EXCLUDE_COURSES, "i") : null;
const DATA_DIR = process.env.DATA_DIR || "data";
const CONTEST_URL = process.env.CONTEST_URL;
const CONTEST_REMIND_HOURS = (process.env.CONTEST_REMIND_HOURS || "72,48,24,12,3,1").split(",").map(Number);
const PUBLIC_URL = process.env.PUBLIC_URL?.replace(/\/+$/, "");
const FEED_TOKEN = process.env.FEED_TOKEN || "";
const FEED_PATHS = feedPaths(FEED_TOKEN);
// No token: the page is the bare origin, as before. With a token the link
// itself is the secret, and /help is the place members see it.
const FEED_URL = PUBLIC_URL && `${PUBLIC_URL}${FEED_PATHS.feed}`;
const PAGE_URL = PUBLIC_URL && (FEED_TOKEN ? `${PUBLIC_URL}${FEED_PATHS.page}` : PUBLIC_URL);
const WELCOME_TEXT = process.env.WELCOME_TEXT || "";
const WELCOME_THREAD_ID = process.env.WELCOME_THREAD_ID || "";
const SCHEDULE_TIME = process.env.SCHEDULE_TIME || "09:00";
const SCHEDULE_DAYS = Number(process.env.SCHEDULE_DAYS || 7);
const SCHEDULE_POLL_MINUTES = Number(process.env.SCHEDULE_POLL_MINUTES || 15);
const SCHEDULE_ORGANIZER = process.env.SCHEDULE_ORGANIZER ?? "timetable@centraluniversity.ru";
const SCHEDULE_EXCLUDE = process.env.SCHEDULE_EXCLUDE ? new RegExp(process.env.SCHEDULE_EXCLUDE, "i") : null;
const SCHEDULE_SIGNUP = process.env.SCHEDULE_SIGNUP ? new RegExp(process.env.SCHEDULE_SIGNUP, "i") : null;
const SUMMARY = Boolean(process.env.OPENROUTER_API_KEY && CHAT_ID);
const REMIND_FILE = `${DATA_DIR}/reminders.json`;
const raffles = openRaffles(`${DATA_DIR}/raffles.sqlite`);
const dmReminders = loadReminders(REMIND_FILE);
const SUMMARY_MODEL = process.env.SUMMARY_MODEL || "anthropic/claude-haiku-5.5";
const SUMMARY_COOLDOWN_SEC = Number(process.env.SUMMARY_COOLDOWN_SEC || 10_800);

const bot = new Bot(BOT_TOKEN);
// On "Too Many Requests" (a burst of albums hits the group limit) Telegram
// says how long to wait; the call is retried after that instead of failing.
bot.api.config.use(autoRetry({ maxRetryAttempts: 5, maxDelaySeconds: 300 }));

// In the forum group every outgoing message goes to the deadlines topic, even
// a reply to a command typed in another topic: ctx.reply would otherwise answer
// in whatever topic the command came from. Only the schedule and video posts,
// addressed to their own topics explicitly, go elsewhere.
const OWN_TOPICS = [SCHEDULE_THREAD_ID, VIDEO_THREAD_ID].filter(Boolean).map(Number);
if (CHAT_ID && THREAD_ID) {
  bot.api.config.use((prev, method, payload, signal) => {
    const toOwnTopic = OWN_TOPICS.includes(payload?.message_thread_id);
    if (method.startsWith("send") && String(payload?.chat_id) === CHAT_ID && !toOwnTopic) {
      payload = { ...payload, message_thread_id: Number(THREAD_ID) };
      delete payload.reply_parameters;
    }
    return prev(method, payload, signal);
  });
}

const send = (chatId, text) =>
  bot.api.sendMessage(chatId, text, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });

// Optional chat summaries (OPENROUTER_API_KEY, see README): `/summary` tells a
// member what they missed, written by a model from what people wrote in the
// group. A bot can't read a chat's history, so every message of the group is
// written down as it arrives and dropped after SUMMARY_DAYS. Registered before
// the other handlers, which don't all pass a message on.
//
// The bot's own topics are left out: the deadlines and schedule topics hold
// only its posts, and the video topic holds videos, which a summary can't see.
// SUMMARY_EXCLUDE_THREADS adds more.
const chatLog = SUMMARY ? openLog(`${DATA_DIR}/messages.sqlite`) : null;
const UNLOGGED_TOPICS = new Set(
  [THREAD_ID, SCHEDULE_THREAD_ID, VIDEO_THREAD_ID, ...(process.env.SUMMARY_EXCLUDE_THREADS || "").split(",")]
    .map((id) => id?.trim())
    .filter(Boolean)
    .map(Number),
);

function logMessage(msg, edited) {
  const topic = topicOf(msg);
  if (topic) chatLog.setTopic(topic);
  const entry = toEntry(msg);
  if (!entry) return;
  if (!edited && msg.from) chatLog.touch(msg.from.id, entry.date);
  if (!UNLOGGED_TOPICS.has(entry.threadId)) chatLog.add(entry);
}

if (SUMMARY) {
  bot.on(["message", "edited_message"], (ctx, next) => {
    if (String(ctx.chat.id) === CHAT_ID) {
      try {
        logMessage(ctx.msg, Boolean(ctx.editedMessage));
      } catch (err) {
        console.error(new Date().toISOString(), "chat log:", err.message);
      }
    }
    return next();
  });
}

async function fetchAllTasks() {
  const tasks = await getTasks();
  return EXCLUDE ? tasks.filter((t) => !EXCLUDE.test(t.course)) : tasks;
}

const upcoming = (tasks, now = Date.now()) => tasks.filter((t) => Date.parse(t.deadline) > now);
const fetchTasks = async () => upcoming(await fetchAllTasks());

// The group summary is edited on every poll, so it says when it was last true.
function renderList(tasks, now, live = false) {
  const soon = tasks.filter((t) => Date.parse(t.deadline) <= now + LIST_DAYS * 86_400_000);
  const text = soon.length
    ? `<b>Дедлайны на ${LIST_DAYS} дней</b>\n\n${formatList(soon, now)}`
    : `На ближайшие ${LIST_DAYS} дней дедлайнов нет 🎉`;
  return live ? `${text}\n\n<i>Обновлено в ${formatTime(now)}</i>` : text;
}

function writeAtomic(file, text) {
  writeFileSync(file + ".tmp", text);
  renameSync(file + ".tmp", file);
}

// The last poll's tasks, for inline answers, which can't wait for the LMS.
let latestTasks = null;

async function tick() {
  const state = loadState();
  let all;
  try {
    all = await fetchAllTasks();
  } catch (err) {
    if (err instanceof SessionExpiredError && !state.sessionAlerted) {
      await send(
        OWNER_ID || CHAT_ID,
        "🔑 Сессия LMS истекла. Запусти <code>bun run login</code> и пришли мне в личку команду, которую он выведет.",
      );
      state.sessionAlerted = true;
      saveState(state);
    }
    throw err;
  }
  state.sessionAlerted = false;
  if (PUBLIC_URL) writeAtomic(FEED_FILE, deadlinesCalendar(all));
  const tasks = upcoming(all);
  latestTasks = all;
  // Without a target chat, only keep the LMS session warm: bootstrapping now
  // would mark reminders as sent that nobody ever saw.
  if (!CHAT_ID) return saveState(state);

  const now = Date.now();
  const { added, moved, reminders } = diff(state, tasks, now, REMIND_HOURS);
  const messages = [];

  if (added.length) messages.push(`🆕 <b>Новые задания</b>\n\n${formatList(added, now)}`);
  for (const { task, from } of moved) {
    messages.push(`🔁 <b>Дедлайн перенесли</b> (было ${escape(formatDate(from))})\n\n${formatTask(task, now)}`);
  }
  const dm = [];
  for (const [hours, list] of [...reminders].sort((a, b) => a[0] - b[0])) {
    const text = `<b>${reminderTitle(hours)}</b>\n\n${formatList(list, now)}`;
    messages.push(text);
    dm.push(text);
  }

  for (const text of messages) await send(CHAT_ID, text);
  saveState(state);
  // Same REMIND_HOURS posts, privately, for people who asked with /remind on.
  // After the save: a failed DM must not make the group post go out again.
  for (const text of dm) await sendDmReminders(text);
  await refreshSummary(tasks, now);
  console.log(new Date().toISOString(), `tasks=${tasks.length} posted=${messages.length}`);
}

// The latest group summary stays pinned; the previous one is unpinned so the
// topic shows a single current list.
const PINNED_FILE = `${DATA_DIR}/pinned.json`;
const pinnedId = () => (existsSync(PINNED_FILE) ? JSON.parse(readFileSync(PINNED_FILE, "utf8")).messageId : null);

async function repin(messageId, previous) {
  await bot.api.pinChatMessage(CHAT_ID, messageId, { disable_notification: true });
  if (previous && previous !== messageId) {
    await bot.api.unpinChatMessage(CHAT_ID, previous).catch((err) => console.error("unpin failed:", err.description));
  }
}

async function pinSummary(messageId) {
  const previous = pinnedId();
  await repin(messageId, previous);
  writeFileSync(PINNED_FILE, JSON.stringify({ messageId }));
}

const EDIT_OPTS = { parse_mode: "HTML", link_preview_options: { is_disabled: true } };

// "ok" or "retry" keep the message. "replace" means Telegram will not edit it.
async function editText(messageId, text) {
  try {
    await bot.api.editMessageText(CHAT_ID, messageId, text, EDIT_OPTS);
    return "ok";
  } catch (err) {
    const reason = err.description ?? err.message;
    const outcome = editOutcome(reason);
    if (outcome !== "ok") console.error("edit failed:", reason);
    return outcome;
  }
}

// The schedule post uses a boolean: false means this message is done.
function editMessage(messageId, text) {
  return editText(messageId, text).then((outcome) => outcome !== "replace");
}

// Between /deadlines calls the pinned summary is rewritten in place after each
// poll: fresh "time left", new tasks in, passed ones out. Once the message is
// too old to edit, a new one is pinned and the old one is removed, so the
// topic does not keep a frozen list next to a fresh one.
async function refreshSummary(tasks, now) {
  const messageId = pinnedId();
  if (!messageId) return;
  await refreshPinnedSummary({
    messageId,
    text: renderList(tasks, now, true),
    edit: editText,
    post: async (body) => (await send(CHAT_ID, body)).message_id,
    pin: async (id, previous) => {
      await repin(id, previous);
      writeFileSync(PINNED_FILE, JSON.stringify({ messageId: id }));
    },
    drop: (id) =>
      bot.api.deleteMessage(CHAT_ID, id).catch((err) => console.error("delete stale summary failed:", err.description ?? err.message)),
  });
}

// Drop the "bot pinned a message" service line the pin leaves in the topic.
bot.on("message:pinned_message", async (ctx, next) => {
  if (String(ctx.chat.id) !== CHAT_ID || ctx.from?.id !== ctx.me.id) return next();
  await ctx.deleteMessage().catch((err) => console.error("delete pin notice failed:", err.description));
});

// Optional video topic (VIDEO_THREAD_ID, see README). A message there with a
// link to a video or photo post is swapped for the media itself: bots can't
// edit other people's messages, so the bot reposts it with the author's name
// and deletes the original. If the download fails, the message stays as it is.
// Two downloads run at a time, so a burst of links can't fill the server, and
// videos longer than VIDEO_MAX_MINUTES are skipped so they don't hold up the rest.
// The same works in a private chat with the bot, for members of the group only,
// so strangers can't download through the proxy; there a failed download gets
// a reply saying why.
const COOKIES_FILE = `${DATA_DIR}/yt-dlp-cookies.txt`;
// From a server in Russia most video sites are blocked; only the downloads
// go through this proxy, the rest of the bot doesn't.
const VIDEO_PROXY = process.env.VIDEO_PROXY || undefined;
const VIDEO_MAX_MINUTES = Number(process.env.VIDEO_MAX_MINUTES || 5);
const enqueue = queue(2);

function sendMedia(chatId, items, extra) {
  const { caption, parse_mode, ...rest } = extra;
  if (items.length === 1 && items[0].type === "photo") {
    return bot.api.sendPhoto(chatId, new InputFile(items[0].file), extra);
  }
  if (items.length === 1) {
    const { file, width, height, duration } = items[0];
    return bot.api.sendVideo(chatId, new InputFile(file), { ...extra, width, height, duration, supports_streaming: true });
  }
  // An album carries one caption, on its first item.
  const album = items.map(({ type, file, width, height, duration }, i) => ({
    type,
    media: new InputFile(file),
    ...(i === 0 && { caption, parse_mode }),
    ...(type === "video" && { width, height, duration, supports_streaming: true }),
  }));
  return bot.api.sendMediaGroup(chatId, album, rest);
}

async function swapForMedia(ctx, link) {
  const isPrivate = ctx.chat.type === "private";
  const chatId = ctx.chat.id;
  const thread = isPrivate ? {} : { message_thread_id: Number(VIDEO_THREAD_ID) };
  // "sending a video…" in the chat header; Telegram drops it after 5 seconds.
  const status = () => bot.api.sendChatAction(chatId, "upload_video", thread).catch(() => {});
  status();
  const typing = setInterval(status, 4500);
  let media;
  try {
    media = await downloadMedia(link.url, { cookies: COOKIES_FILE, proxy: VIDEO_PROXY, maxDurationSec: VIDEO_MAX_MINUTES * 60 });
    // Anonymous admins post as the group itself.
    const name = isPrivate ? null : ctx.msg.sender_chat?.title ?? [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ");
    await sendMedia(chatId, media.items, {
      ...thread,
      caption: formatCaption({ name, text: ctx.msg.text, link }),
      parse_mode: "HTML",
      // Keeps a reply a reply after the original is gone.
      ...(ctx.msg.reply_to_message && !ctx.msg.reply_to_message.forum_topic_created && {
        reply_parameters: { message_id: ctx.msg.reply_to_message.message_id, allow_sending_without_reply: true },
      }),
    });
    await ctx.deleteMessage().catch((err) => console.error("delete link failed:", err.description));
    console.log(new Date().toISOString(), `media from ${ctx.from.id} in ${chatId}: ${media.items.map((i) => i.type).join(",")} ${link.url}`);
  } catch (err) {
    const reason = err.description ?? err.message;
    console.error(new Date().toISOString(), `media ${link.url}:`, reason);
    if (isPrivate) await ctx.reply(`Не получилось скачать: ${reason}`, { reply_parameters: { message_id: ctx.msg.message_id } }).catch(() => {});
  } finally {
    clearInterval(typing);
    media?.cleanup();
  }
}

const MEMBER = new Set(["creator", "administrator", "member"]);
async function isGroupMember(userId) {
  if (String(userId) === OWNER_ID) return true;
  const member = await bot.api.getChatMember(CHAT_ID, userId).catch(() => null);
  return MEMBER.has(member?.status) || (member?.status === "restricted" && member.is_member);
}

bot.on("message:text", async (ctx, next) => {
  if (!VIDEO_THREAD_ID || !CHAT_ID || ctx.msg.text.startsWith("/")) return next();
  const inVideoTopic = String(ctx.chat.id) === CHAT_ID && ctx.msg.message_thread_id === Number(VIDEO_THREAD_ID);
  const inPrivate = ctx.chat.type === "private";
  const link = (inVideoTopic || inPrivate) && findMediaLink(ctx.msg.text, ctx.msg.entities);
  if (!link || (inPrivate && !(await isGroupMember(ctx.from.id)))) return next();
  enqueue(() => swapForMedia(ctx, link));
});

// Inline mode (turned on in @BotFather, see README): "@bot <link>" in any
// chat sends the video or photo there, "@bot" alone the deadlines summary.
// Only for members of the group, like the private chat.
//
// An inline answer can't carry a file, only one already on Telegram's servers,
// and has to come within seconds, while a download takes longer. So the bot
// answers with a placeholder photo. Once the user sends it, Telegram reports
// the message (chosen_inline_result, needs inline feedback on in @BotFather),
// and the bot downloads the link, uploads the file to the owner's private chat
// to get a file_id, deletes it there, and swaps the placeholder for it. A link
// sent before is answered with the file straight away.
const INLINE_MEDIA = Boolean(VIDEO_THREAD_ID && CHAT_ID && OWNER_ID);
const PLACEHOLDER_FILE = fileURLToPath(new URL("./assets/loading.jpg", import.meta.url));
const STORED_MAX = 300;
const stored = new Map(); // url → item on Telegram's servers
const storing = new Map(); // url → promise of it, so a link sent twice downloads once

// Uploads to the owner's chat and deletes it there: the file_id stays valid.
async function store(item, count) {
  const extra = { disable_notification: true };
  const msg =
    item.type === "photo"
      ? await bot.api.sendPhoto(OWNER_ID, new InputFile(item.file), extra)
      : await bot.api.sendVideo(OWNER_ID, new InputFile(item.file), {
          ...extra,
          width: item.width,
          height: item.height,
          duration: item.duration,
          supports_streaming: true,
        });
  bot.api.deleteMessage(OWNER_ID, msg.message_id).catch(() => {});
  return storedItem(msg, item, count);
}

let placeholder = null;
const placeholderId = () =>
  (placeholder ??= store({ type: "photo", file: PLACEHOLDER_FILE }).then(
    (item) => item.fileId,
    (err) => {
      placeholder = null;
      throw err;
    },
  ));

function storeLink(url) {
  if (stored.has(url)) return Promise.resolve(stored.get(url));
  if (storing.has(url)) return storing.get(url);
  const job = async () => {
    const media = await downloadMedia(url, { cookies: COOKIES_FILE, proxy: VIDEO_PROXY, maxDurationSec: VIDEO_MAX_MINUTES * 60 });
    try {
      return await store(media.items[0], media.items.length);
    } finally {
      media.cleanup();
    }
  };
  // Shares the download queue with the video topic and the private chat.
  const promise = new Promise((resolve, reject) => enqueue(() => job().then(resolve, reject)))
    .then((item) => {
      if (stored.size >= STORED_MAX) stored.delete(stored.keys().next().value);
      stored.set(url, item);
      return item;
    })
    .finally(() => storing.delete(url));
  storing.set(url, promise);
  return promise;
}

// Every keystroke is a new inline query, so membership is looked up once
// in a while, not each time.
const memberChecks = new Map(); // userId → { ok, at }
async function isMemberCached(userId) {
  const hit = memberChecks.get(userId);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.ok;
  const ok = await isGroupMember(userId);
  if (memberChecks.size > 1000) memberChecks.clear();
  memberChecks.set(userId, { ok, at: Date.now() });
  return ok;
}

async function deadlinesResult() {
  latestTasks ??= await fetchAllTasks();
  const now = Date.now();
  const tasks = upcoming(latestTasks, now);
  const next = tasks
    .filter((t) => Date.parse(t.deadline) <= now + LIST_DAYS * 86_400_000)
    .toSorted((a, b) => Date.parse(a.deadline) - Date.parse(b.deadline))[0];
  return {
    type: "article",
    id: "deadlines",
    title: `Дедлайны на ${LIST_DAYS} дней`,
    description: next ? `Ближайший: ${next.name}, ${formatLeft(next.deadline, now)}` : "Дедлайнов нет 🎉",
    input_message_content: { message_text: renderList(tasks, now), parse_mode: "HTML", link_preview_options: { is_disabled: true } },
  };
}

bot.on("inline_query", async (ctx) => {
  const { query, from } = ctx.inlineQuery;
  // Answers differ by person (members only), so Telegram mustn't share them.
  const personal = { is_personal: true, cache_time: 10 };
  if (!(await isMemberCached(from.id))) {
    return ctx
      .answerInlineQuery([], { ...personal, cache_time: 60, button: { text: "Только для участников группы", start_parameter: "inline" } })
      .catch((err) => console.error("inline answer failed:", err.description ?? err.message));
  }
  const link = INLINE_MEDIA && findMediaUrl(query);
  let results = [];
  try {
    if (link) {
      const item = stored.get(link.url);
      const caption = inlineCaption(query, link, item?.count);
      results = [
        item
          ? cachedResult("stored", item, caption)
          : {
              type: "photo",
              id: "download",
              photo_file_id: await placeholderId(),
              title: "Отправить видео или фото",
              caption: pendingCaption(caption),
              parse_mode: "HTML",
              // Without a keyboard Telegram doesn't say which message to edit.
              reply_markup: { inline_keyboard: [[{ text: "Открыть источник", url: link.url }]] },
            },
      ];
    } else {
      results = [await deadlinesResult()];
    }
  } catch (err) {
    console.error(new Date().toISOString(), "inline query:", err.description ?? err.message);
  }
  await ctx.answerInlineQuery(results, personal).catch((err) => console.error("inline answer failed:", err.description ?? err.message));
});

async function fillPlaceholder({ query, inline_message_id: id, from }) {
  const link = findMediaUrl(query);
  try {
    const item = await storeLink(link.url);
    await bot.api.editMessageMediaInline(id, inputMedia(item, inlineCaption(query, link, item.count)));
    console.log(new Date().toISOString(), `inline media from ${from.id}: ${item.type} ${link.url}`);
  } catch (err) {
    const reason = String(err.description ?? err.message).slice(0, 200);
    console.error(new Date().toISOString(), `inline media ${link.url}:`, reason);
    await bot.api
      .editMessageCaptionInline(id, { caption: failedCaption(inlineCaption(query, link), reason), parse_mode: "HTML" })
      .catch(() => {});
  }
}

// Not awaited: updates are handled one at a time, and a download would hold
// up every one behind it.
bot.chosenInlineResult("download", (ctx) => {
  const result = ctx.chosenInlineResult;
  if (INLINE_MEDIA && result.inline_message_id && findMediaUrl(result.query)) fillPlaceholder(result);
});

const lastRun = new Map();
bot.on("message:text", async (ctx, next) => {
  const verdict = guardCommand(
    {
      text: ctx.msg.text,
      chatId: ctx.chat.id,
      chatType: ctx.chat.type,
      threadId: ctx.msg.message_thread_id,
      userId: ctx.from.id,
      now: Date.now(),
    },
    lastRun,
    {
      chatId: CHAT_ID,
      threadId: THREAD_ID,
      botUsername: ctx.me.username,
      groupCooldownMs: GROUP_COOLDOWN_SEC * 1000,
      privateCooldownMs: PRIVATE_COOLDOWN_SEC * 1000,
      ownerId: OWNER_ID,
    },
  );
  if (!verdict) return next();
  console.log(new Date().toISOString(), `/${verdict.command} from ${ctx.from.id} in ${ctx.chat.id}#${ctx.msg.message_thread_id ?? "-"}`, verdict);
  if (verdict.remove) await ctx.deleteMessage().catch((err) => console.error("delete failed:", err.description));
  if (verdict.run) return next();
});

// `/summary` tells one member what they missed, so it answers in private,
// wherever it was typed. With no argument it covers the time since the
// member's last message in the group, the nearest a bot gets to "unread": only
// their own app knows what they have read. `/summary 3d` covers days,
// `/summary 200` the last messages.
const SUMMARY_DAYS = 7;
const SUMMARY_MAX_MESSAGES = 1000;
// Fewer new messages than this are quicker to read than to summarize.
const SUMMARY_MIN_MESSAGES = 10;
const HTML_TEXT = { parse_mode: "HTML", link_preview_options: { is_disabled: true } };
const summaryLimits = { maxDays: SUMMARY_DAYS, minMessages: SUMMARY_MIN_MESSAGES, maxMessages: SUMMARY_MAX_MESSAGES };
const summaryJobs = queue(2);
// Every summary is a paid request, so a member gets one per SUMMARY_COOLDOWN_SEC.
const lastSummary = new Map(); // userId → when their last summary was started

// The transformer above would move a message for the group into the deadlines
// topic; this one sends where it is told.
const direct = new Api(BOT_TOKEN);
direct.config.use(autoRetry({ maxRetryAttempts: 5, maxDelaySeconds: 300 }));

// "2 ч 15 мин", rounded up to the minute.
function formatWait(ms) {
  const minutes = Math.ceil(ms / 60_000);
  return [minutes >= 60 && `${Math.floor(minutes / 60)} ч`, minutes % 60 && `${minutes % 60} мин`].filter(Boolean).join(" ");
}

async function writeSummary(period, found) {
  const transcript = buildTranscript(found.messages, chatLog.topics(), {
    period,
    now: Date.now(),
    general: process.env.SUMMARY_GENERAL_NAME || undefined,
  });
  const result = await summarize({
    apiKey: process.env.OPENROUTER_API_KEY,
    model: SUMMARY_MODEL,
    transcript,
    proxy: process.env.SUMMARY_PROXY || undefined,
  });
  return splitMessage(renderSummary(result, { heading: "Что было в чате", period, chatId: CHAT_ID, ...found }));
}

// Why a summary failed, for the log and the owner.
function summaryFailure(err) {
  if (err.status === 401 || err.status === 403) return "ключ OPENROUTER_API_KEY не подошёл";
  if (err.status === 402) return "на счёте OpenRouter закончились деньги";
  if (err.status === 429) return "упёрлись в лимит запросов к модели";
  if (err.status) return `OpenRouter ответил ${err.status}: ${err.message}`;
  return err.description ?? err.message;
}

// What to answer first: a refusal, or "reading…" together with the job that
// writes the summary.
function planSummary(user, window) {
  if (!window) {
    return {
      text: `Формат: /summary, /summary 3d (от 1 до ${SUMMARY_DAYS} дней) или /summary 200 (от ${SUMMARY_MIN_MESSAGES} до ${SUMMARY_MAX_MESSAGES} последних сообщений).`,
    };
  }
  const now = Date.now();
  const seen = window.kind === "since" ? chatLog.lastSeen(user.id) : null;
  // Someone who never wrote in the chat gets the last day; someone silent
  // for longer than the log reaches, all of it.
  if (window.kind === "since" && !seen) window = { kind: "days", days: 1 };
  else if (window.kind === "since" && seen < now - SUMMARY_DAYS * DAY_MS) window = { kind: "days", days: SUMMARY_DAYS };
  const period = windowLabel(window, seen);
  const from = window.kind === "since" ? seen : window.kind === "days" ? now - window.days * DAY_MS : 0;
  const found = chatLog.window({ from, limit: window.kind === "count" ? window.count : SUMMARY_MAX_MESSAGES });
  // Asked for a number of messages, that number is all there is to tell.
  if (window.kind === "count") found.total = found.messages.length;

  if (found.messages.length < SUMMARY_MIN_MESSAGES) {
    const scope = window.kind === "count" ? "В чате" : `${period[0].toUpperCase()}${period.slice(1)} в чате`;
    const amount = found.messages.length ? `всего ${countMessages(found.messages.length)}` : "не было сообщений";
    const hint = window.kind === "since" ? "\nЗа другое время: /summary 1d" : "";
    return { text: `${escape(scope)} ${amount}, пересказывать нечего.${hint}` };
  }
  const wait = SUMMARY_COOLDOWN_SEC * 1000 - (now - (lastSummary.get(user.id) ?? -Infinity));
  if (wait > 0 && String(user.id) !== OWNER_ID) {
    return { text: `Пересказ можно просить раз в ${formatWait(SUMMARY_COOLDOWN_SEC * 1000)}, следующий будет доступен через ${formatWait(wait)}.` };
  }
  return { text: `⏳ Читаю ${countMessages(found.messages.length)}…`, run: () => writeSummary(period, found) };
}

// A bot can't write to someone first. The button opens the private chat, and
// its Start sends `/start summary_…`, which runs the same request there.
async function inviteToPrivate(ctx, window) {
  const spec = window ? windowSpec(window) : "";
  const msg = await direct.sendMessage(
    CHAT_ID,
    `<a href="tg://user?id=${ctx.from.id}">${escape(ctx.from.first_name)}</a>, пересказ пришлю в личку, но сначала открой меня там: первым я написать не могу.`,
    {
      ...HTML_TEXT,
      ...(ctx.msg.is_topic_message && { message_thread_id: ctx.msg.message_thread_id }),
      reply_markup: { inline_keyboard: [[{ text: "Открыть бота", url: `https://t.me/${ctx.me.username}?start=summary${spec && `_${spec}`}` }]] },
    },
  );
  setTimeout(() => direct.deleteMessage(CHAT_ID, msg.message_id).catch(() => {}), 60_000);
}

async function requestSummary(ctx, arg) {
  const inGroup = String(ctx.chat.id) === CHAT_ID;
  if (!SUMMARY || (!inGroup && ctx.chat.type !== "private")) return;
  const user = ctx.from;
  const window = parseWindow(arg, summaryLimits);
  // The summary quotes the group, so outside it only members get one.
  const plan =
    inGroup || (await isMemberCached(user.id)) ? planSummary(user, window) : { text: "Пересказ чата доступен только участникам группы." };
  let notice;
  try {
    notice = await bot.api.sendMessage(user.id, plan.text, HTML_TEXT);
  } catch (err) {
    if (inGroup && err instanceof GrammyError && err.error_code === 403) return inviteToPrivate(ctx, window);
    throw err;
  }
  if (!plan.run) return;
  lastSummary.set(user.id, Date.now());
  // Not awaited: the model takes a while, and updates are handled one at a time.
  summaryJobs(async () => {
    try {
      for (const part of await plan.run()) await bot.api.sendMessage(user.id, part, HTML_TEXT);
      await bot.api.deleteMessage(user.id, notice.message_id).catch(() => {});
      console.log(new Date().toISOString(), `summary for ${user.id}: ${arg || "since last message"}`);
    } catch (err) {
      // A failed summary doesn't use up the member's limit.
      lastSummary.delete(user.id);
      const reason = summaryFailure(err);
      console.error(new Date().toISOString(), `summary for ${user.id}:`, reason);
      const detail = String(user.id) === OWNER_ID ? `\n${reason}` : "";
      await bot.api.editMessageText(user.id, notice.message_id, `Не получилось пересказать чат, попробуй позже.${detail}`).catch(() => {});
    }
  });
}

bot.command("summary", (ctx) => requestSummary(ctx, ctx.match));

// /deadlines, /help and /remind in a private chat only for members of the
// configured group. In any other group the guard already refused them.
// With no CHAT_ID there is no group to check, so a private chat still works.
async function acceptHere(ctx) {
  if (String(ctx.chat.id) === CHAT_ID) return true;
  if (ctx.chat.type !== "private") return false;
  if (!CHAT_ID || (await isMemberCached(ctx.from.id))) return true;
  await ctx.reply("Только для участников группы.").catch(() => {});
  return false;
}

// A reply that belongs in the private chat. From the group, a person who
// never opened the bot gets a button there for a minute, same as /summary,
// and nothing stays in the topic.
async function replyPrivate(ctx, text, { invite = false } = {}) {
  if (ctx.chat.type === "private") {
    await ctx.reply(text, HTML_TEXT);
    return "sent";
  }
  try {
    await direct.sendMessage(ctx.from.id, text, HTML_TEXT);
    return "sent";
  } catch (err) {
    if (!(err instanceof GrammyError) || err.error_code !== 403) throw err;
    if (!invite) return "unreachable";
    const msg = await direct.sendMessage(
      CHAT_ID,
      `<a href="tg://user?id=${ctx.from.id}">${escape(ctx.from.first_name)}</a>, напоминания пришлю в личку, но сначала открой меня там: первым я написать не могу.`,
      {
        ...HTML_TEXT,
        ...(ctx.msg.is_topic_message && { message_thread_id: ctx.msg.message_thread_id }),
        reply_markup: { inline_keyboard: [[{ text: "Открыть бота", url: `https://t.me/${ctx.me.username}?start=remind` }]] },
      },
    );
    setTimeout(() => direct.deleteMessage(CHAT_ID, msg.message_id).catch(() => {}), 60_000);
    return "unreachable";
  }
}

function remindStatusText(on) {
  return on
    ? "Напоминания о дедлайнах приходят в личку. Выключить: /remind off."
    : "Напоминания в личку выключены. Включить: /remind on.";
}

function storeReminders(next) {
  dmReminders.clear();
  for (const userId of next) dmReminders.add(userId);
  saveReminders(REMIND_FILE, dmReminders);
}

async function applyRemind(ctx, action) {
  const inGroup = String(ctx.chat.id) === CHAT_ID;
  if (!inGroup && ctx.chat.type !== "private") return;
  if (!(await acceptHere(ctx))) return;
  if (!action) {
    await replyPrivate(ctx, "Формат: /remind on или /remind off.");
    return;
  }
  const id = String(ctx.from.id);
  if (action === "status") {
    await replyPrivate(ctx, remindStatusText(dmReminders.has(id)));
    return;
  }
  if (action === "off") {
    storeReminders(applyReminderAction(dmReminders, id, "off"));
    await replyPrivate(ctx, remindStatusText(false));
    return;
  }
  // Saved only once a private chat exists. The Start button opts them in.
  const delivery = await replyPrivate(ctx, remindStatusText(true), { invite: true });
  if (delivery !== "sent") return;
  storeReminders(applyReminderAction(dmReminders, id, "on"));
}

// Copies of the REMIND_HOURS posts. One blocked chat does not stop the rest.
async function sendDmReminders(text) {
  for (const id of [...dmReminders]) {
    try {
      await direct.sendMessage(id, text, HTML_TEXT);
    } catch (err) {
      console.error(new Date().toISOString(), `dm reminder ${id}:`, err.description ?? err.message);
    }
  }
}

bot.command("remind", (ctx) => applyRemind(ctx, parseRemind(ctx.match)));

// Raffles stay in the topic where the admin typed the command. `direct` skips
// the transformer above, which would otherwise move every group send into the
// deadlines topic. The end time is a row in raffles.sqlite: on boot the timer
// is armed again, and a minute loop draws anything whose time passed while
// the process was down.
const ADMIN_STATUS = new Set(["creator", "administrator"]);
// Messages sent "as the group" come from Telegram's anonymous-admin bot.
const ANONYMOUS_ADMIN_ID = 1087968824;
const raffleTimers = new Map();
const refreshTimers = new Map();
const refreshedAt = new Map();
const settling = new Map();

function topicId(msg) {
  return msg?.is_topic_message ? msg.message_thread_id : null;
}

function sayInTopic(chatId, threadId, text, extra = {}) {
  return direct.sendMessage(chatId, text, {
    ...HTML_TEXT,
    ...(threadId && { message_thread_id: threadId }),
    ...extra,
  });
}

function clearRaffleTimer(id) {
  const timer = raffleTimers.get(id);
  if (timer) clearTimeout(timer);
  raffleTimers.delete(id);
}

function writeDenied(err) {
  const reason = `${err?.error_code ?? ""} ${err?.description ?? err?.message ?? ""}`;
  return /not enough rights|CHAT_WRITE_FORBIDDEN|have no rights|need administrator|TOPIC_CLOSED|message thread not found/i.test(reason);
}

async function isChatAdmin(ctx) {
  if (ctx.from?.id === ANONYMOUS_ADMIN_ID) return true;
  if (ctx.msg?.sender_chat?.id === ctx.chat.id) return true;
  try {
    const member = await bot.api.getChatMember(ctx.chat.id, ctx.from.id);
    return ADMIN_STATUS.has(member.status);
  } catch (err) {
    const reason = err.description ?? err.message ?? "";
    if (err.error_code === 403 || /not enough rights|CHAT_ADMIN_REQUIRED/i.test(reason)) return "forbidden";
    console.error(new Date().toISOString(), "raffle admin check:", reason);
    return false;
  }
}

async function adminOnly(ctx) {
  const verdict = await isChatAdmin(ctx);
  if (verdict === true) return true;
  const text =
    verdict === "forbidden"
      ? "Не вижу администраторов чата: боту нужно право администратора."
      : "Розыгрыш могут запускать только администраторы чата.";
  const thread = topicId(ctx.msg);
  const msg = await sayInTopic(ctx.chat.id, thread, text).catch(() => null);
  if (msg) setTimeout(() => direct.deleteMessage(ctx.chat.id, msg.message_id).catch(() => {}), 60_000);
  else await direct.sendMessage(ctx.from.id, text, HTML_TEXT).catch(() => {});
  return false;
}

async function announceRaffle(result) {
  const { raffle, winners, participants } = result;
  if (raffle.messageId) {
    await direct
      .editMessageText(raffle.chatId, raffle.messageId, formatRaffle(raffle, participants.length), {
        ...HTML_TEXT,
        reply_markup: { inline_keyboard: [] },
      })
      .catch((err) => {
        const reason = err.description ?? err.message ?? "";
        if (!/message is not modified|message to edit not found|MESSAGE_ID_INVALID/i.test(reason)) {
          console.error(new Date().toISOString(), "raffle edit:", reason);
        }
      });
  }
  await sayInTopic(raffle.chatId, raffle.threadId, formatWinners(raffle, winners, participants.length), {
    ...(raffle.messageId && {
      reply_parameters: { message_id: raffle.messageId, allow_sending_without_reply: true },
    }),
  });
}

// One draw per raffle. A second call waits for the first and gets the same
// winners, so a timer and /draw cannot announce two different results.
function settleRaffle(id) {
  const existing = settling.get(id);
  if (existing) return existing;
  const job = (async () => {
    clearRaffleTimer(id);
    const result = raffles.finish(id, Date.now(), pickWinners);
    if (!result || result.raffle.status !== "drawn" || result.raffle.announced) return result;
    await announceRaffle(result);
    raffles.markAnnounced(id);
    console.log(new Date().toISOString(), `raffle ${id}: ${result.winners.length} of ${result.participants.length}`);
    return { ...result, raffle: { ...result.raffle, announced: true } };
  })().catch((err) => {
    console.error(new Date().toISOString(), `raffle ${id}:`, err.description ?? err.message);
    return null;
  });
  settling.set(id, job);
  job.finally(() => settling.delete(id));
  return job;
}

function armRaffle(raffle, now = Date.now()) {
  clearRaffleTimer(raffle.id);
  if (!raffle || raffle.status !== "open" || raffle.endsAt == null) return;
  const remaining = raffle.endsAt - now;
  if (remaining <= 0) {
    settleRaffle(raffle.id);
    return;
  }
  const delay = timeoutDelay(raffle.endsAt, now);
  const timer = setTimeout(() => {
    raffleTimers.delete(raffle.id);
    const current = raffles.get(raffle.id);
    if (current) armRaffle(current);
  }, delay);
  raffleTimers.set(raffle.id, timer);
}

function scheduleRaffleRefresh(id) {
  if (refreshTimers.has(id)) return;
  const wait = editDelay(refreshedAt.get(id) ?? 0, Date.now(), RAFFLE_EDIT_GAP_MS);
  const timer = setTimeout(async () => {
    refreshTimers.delete(id);
    refreshedAt.set(id, Date.now());
    const raffle = raffles.get(id);
    if (!raffle || raffle.status !== "open" || !raffle.messageId) return;
    try {
      await direct.editMessageText(raffle.chatId, raffle.messageId, formatRaffle(raffle, raffles.count(id)), {
        ...HTML_TEXT,
        reply_markup: raffleKeyboard(id),
      });
    } catch (err) {
      const reason = err.description ?? err.message ?? "";
      if (/message is not modified|message to edit not found|MESSAGE_ID_INVALID/i.test(reason)) return;
      console.error(new Date().toISOString(), "raffle count:", reason);
    }
  }, wait);
  refreshTimers.set(id, timer);
}

function raffleTarget(ctx) {
  const reply = raffleReply(ctx.msg);
  if (!reply) return { raffle: raffles.latestOpen(ctx.chat.id), replied: false };
  return { raffle: raffles.findByMessage(ctx.chat.id, reply.message_id), replied: true };
}

async function startRaffle(ctx) {
  if (String(ctx.chat.id) !== String(CHAT_ID)) return;
  if (!(await adminOnly(ctx))) return;
  const parsed = parseRaffle(ctx.match);
  const thread = topicId(ctx.msg);
  if (!parsed.ok) {
    await sayInTopic(ctx.chat.id, thread, raffleErrorText(parsed.error)).catch((err) =>
      console.error("raffle usage:", err.description ?? err.message),
    );
    return;
  }
  const created = raffles.create({
    chatId: ctx.chat.id,
    threadId: thread,
    prize: parsed.prize,
    winnerCount: parsed.winnerCount,
    createdBy: ctx.from.id,
    endsAt: parsed.endsAt,
    now: Date.now(),
  });
  try {
    const msg = await sayInTopic(ctx.chat.id, thread, formatRaffle(created, 0), { reply_markup: raffleKeyboard(created.id) });
    const stored = raffles.setMessage(created.id, msg.message_id);
    if (stored.endsAt) armRaffle(stored);
  } catch (err) {
    raffles.drop(created.id);
    const reason = err.description ?? err.message ?? "";
    console.error(new Date().toISOString(), "raffle post:", reason);
    const text = writeDenied(err)
      ? "Не получилось отправить розыгрыш: у бота нет права писать в эту тему."
      : "Не получилось отправить розыгрыш, попробуй ещё раз.";
    const told = await sayInTopic(ctx.chat.id, thread, text).catch(() => null);
    if (!told) await direct.sendMessage(ctx.from.id, text, HTML_TEXT).catch(() => {});
  }
}

async function drawRaffle(ctx) {
  if (String(ctx.chat.id) !== String(CHAT_ID)) return;
  if (!(await adminOnly(ctx))) return;
  const thread = topicId(ctx.msg);
  const { raffle, replied } = raffleTarget(ctx);
  if (!raffle) {
    const text = replied
      ? "Это не сообщение розыгрыша. Ответь на него или напиши /draw без ответа."
      : "Сейчас нет открытого розыгрыша.";
    await sayInTopic(ctx.chat.id, thread, text).catch(() => {});
    return;
  }
  if (raffle.status === "cancelled") {
    await sayInTopic(ctx.chat.id, thread, "Этот розыгрыш отменён.").catch(() => {});
    return;
  }
  if (raffle.status === "drawn" && raffle.announced) {
    await sayInTopic(ctx.chat.id, thread, "Итог этого розыгрыша уже подведён.").catch(() => {});
    return;
  }
  const result = await settleRaffle(raffle.id);
  if (result?.raffle?.status === "cancelled") {
    await sayInTopic(ctx.chat.id, thread, "Этот розыгрыш отменён.").catch(() => {});
    return;
  }
  if (!result?.raffle?.announced) {
    await sayInTopic(ctx.chat.id, thread, "Не получилось отправить итог. Попробую ещё раз сам.").catch(() => {});
    return;
  }
  if (String(thread ?? "") !== String(raffle.threadId ?? "")) {
    await sayInTopic(ctx.chat.id, thread, "Итог опубликован у сообщения розыгрыша.").catch(() => {});
  }
}

async function cancelRaffle(ctx) {
  if (String(ctx.chat.id) !== String(CHAT_ID)) return;
  if (!(await adminOnly(ctx))) return;
  const thread = topicId(ctx.msg);
  const { raffle, replied } = raffleTarget(ctx);
  if (!raffle || raffle.status !== "open") {
    const text = !raffle
      ? replied
        ? "Это не сообщение розыгрыша."
        : "Сейчас нет открытого розыгрыша."
      : raffle.status === "cancelled"
        ? "Этот розыгрыш уже отменён."
        : "Итог этого розыгрыша уже подведён.";
    await sayInTopic(ctx.chat.id, thread, text).catch(() => {});
    return;
  }
  clearRaffleTimer(raffle.id);
  const cancelled = raffles.cancel(raffle.id);
  if (!cancelled) {
    await sayInTopic(ctx.chat.id, thread, "Этот розыгрыш уже закрыт.").catch(() => {});
    return;
  }
  if (cancelled.messageId) {
    await direct
      .editMessageText(cancelled.chatId, cancelled.messageId, formatRaffle(cancelled, raffles.count(cancelled.id)), {
        ...HTML_TEXT,
        reply_markup: { inline_keyboard: [] },
      })
      .catch((err) => console.error("raffle cancel edit:", err.description ?? err.message));
  }
  const text = `Розыгрыш «${escape(cancelled.prize)}» отменён.`;
  await sayInTopic(cancelled.chatId, cancelled.threadId, text).catch((err) =>
    console.error("raffle cancel:", err.description ?? err.message),
  );
  if (String(thread ?? "") !== String(cancelled.threadId ?? "")) {
    await sayInTopic(ctx.chat.id, thread, text).catch(() => {});
  }
}

async function listRaffleParticipants(ctx) {
  if (String(ctx.chat.id) !== String(CHAT_ID)) return;
  if (!(await adminOnly(ctx))) return;
  const thread = topicId(ctx.msg);
  const reply = raffleReply(ctx.msg);
  const raffle = reply ? raffles.findByMessage(ctx.chat.id, reply.message_id) : raffles.latestRelevant(ctx.chat.id);
  if (!raffle) {
    await sayInTopic(ctx.chat.id, thread, reply ? "Это не сообщение розыгрыша." : "В этом чате ещё не было розыгрышей.").catch(() => {});
    return;
  }
  const text = formatParticipantList(raffle, raffles.participants(raffle.id));
  for (const part of splitMessage(text)) {
    await sayInTopic(ctx.chat.id, thread, part);
  }
}

bot.command("raffle", (ctx) => startRaffle(ctx));
bot.command("draw", (ctx) => drawRaffle(ctx));
bot.command("cancelraffle", (ctx) => cancelRaffle(ctx));
bot.command("raffle_participants", (ctx) => listRaffleParticipants(ctx));

bot.callbackQuery(/^raffle:join:(\d+)$/, async (ctx) => {
  const id = Number(ctx.match[1]);
  try {
    if (ctx.from.is_bot) {
      await ctx.answerCallbackQuery({ text: "Боты не участвуют" });
      return;
    }
    const raffle = raffles.get(id);
    if (!raffle) {
      await ctx.answerCallbackQuery({ text: "Этот розыгрыш уже закончился" });
      return;
    }
    if (String(raffle.chatId) !== String(ctx.chat?.id ?? "")) {
      await ctx.answerCallbackQuery({ text: "Эта кнопка не из этого чата" });
      return;
    }
    const outcome = raffles.join(
      id,
      {
        userId: ctx.from.id,
        username: ctx.from.username ?? null,
        firstName: ctx.from.first_name ?? "",
        lastName: ctx.from.last_name ?? null,
      },
      Date.now(),
    );
    const text =
      outcome === "joined" ? "Ты в списке" : outcome === "already" ? "Ты уже участвуешь" : "Этот розыгрыш уже закончился";
    await ctx.answerCallbackQuery({ text });
    if (outcome === "joined") scheduleRaffleRefresh(id);
  } catch (err) {
    console.error(new Date().toISOString(), "raffle join:", err.description ?? err.message);
    await ctx.answerCallbackQuery({ text: "Не получилось записать тебя, попробуй ещё раз" }).catch(() => {});
  }
});

async function raffleSweep() {
  const now = Date.now();
  const plan = classifyPending(raffles.listPending(), now);
  for (const raffle of [...plan.due, ...plan.unannounced]) await settleRaffle(raffle.id);
  for (const raffle of plan.waiting) {
    if (!raffleTimers.has(raffle.id)) armRaffle(raffle, now);
  }
}

function raffleLoop() {
  raffleSweep()
    .catch((err) => console.error(new Date().toISOString(), "raffle:", err.description ?? err.message))
    .finally(() => setTimeout(raffleLoop, 60_000));
}

// The "open the bot" button leads here. `remind` opts in to private reminders.
bot.command("start", (ctx, next) => {
  if (ctx.chat.type === "private" && ctx.match.trim() === "remind") return applyRemind(ctx, "on");
  const asked = ctx.chat.type === "private" && ctx.match.match(/^summary(?:_(\w+))?$/);
  return SUMMARY && asked ? requestSummary(ctx, asked[1] ?? "") : next();
});

bot.command(["start", "help"], async (ctx) => {
  if (!(await acceptHere(ctx))) return;
  return ctx.reply(
    [
      "Слежу за дедлайнами в LMS ЦУ и пишу сюда:",
      "• когда появляется новое задание,",
      `• за ${REMIND_HOURS.map((h) => (h >= 24 ? `${h / 24} дн` : `${h} ч`)).join(", ")} до дедлайна,`,
      "• если дедлайн перенесли.",
      "",
      `/deadlines — сводка на ${LIST_DAYS} дней. Пиши в любой теме: команда удалится, а сводка придёт сюда (не чаще раза в час).`,
      "/remind on — те же напоминания в личку. /remind off — выключить.",
      "",
      ...RAFFLE_HELP,
      ...(SCHEDULE_ICS_URL
        ? ["", `В теме расписания каждый день в ${SCHEDULE_TIME} пишу, какие сегодня пары, и сообщаю, если пару перенесли или отменили.`]
        : []),
      ...(PAGE_URL ? ["", `Дедлайны в своём календаре: ${PAGE_URL}`] : []),
      ...(SUMMARY
        ? [
            "",
            `/summary — пересказ того, что было в чате с твоего последнего сообщения. /summary 3d — за дни (до ${SUMMARY_DAYS}), /summary 200 — последние сообщения (до ${SUMMARY_MAX_MESSAGES}). Отвечаю в личку, не чаще раза в ${formatWait(SUMMARY_COOLDOWN_SEC * 1000)}.`,
          ]
        : []),
      "",
      `В любом чате: @${ctx.me.username} — сводка дедлайнов${INLINE_MEDIA ? `, @${ctx.me.username} ссылка — видео или фото по ней` : ""}. Только для участников группы.`,
    ].join("\n"),
    { link_preview_options: { is_disabled: true } },
  );
});

bot.command("deadlines", async (ctx) => {
  if (!(await acceptHere(ctx))) return;
  try {
    const inGroup = String(ctx.chat.id) === CHAT_ID;
    const text = renderList(await fetchTasks(), Date.now(), inGroup);
    const msg = await ctx.reply(text, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    if (inGroup) await pinSummary(msg.message_id);
  } catch (err) {
    console.error(err);
    await ctx.reply("Не получилось достучаться до LMS, попробуй позже.");
  }
});

// Optional welcome (WELCOME_TEXT, see README). Posted with the plain API so
// the deadlines-topic transformer does not move it. The join and leave lines
// are removed, the same way the "pinned a message" line is.
async function deleteService(ctx, label) {
  await ctx.deleteMessage().catch((err) => console.error(`delete ${label} failed:`, err.description ?? err.message));
}

bot.on("message:new_chat_members", async (ctx) => {
  if (!WELCOME_TEXT || String(ctx.chat.id) !== CHAT_ID) return;
  const text = welcomeMessage(ctx.msg.new_chat_members, WELCOME_TEXT);
  if (text) {
    try {
      await direct.sendMessage(CHAT_ID, text, {
        ...HTML_TEXT,
        ...(WELCOME_THREAD_ID && { message_thread_id: Number(WELCOME_THREAD_ID) }),
      });
    } catch (err) {
      console.error("welcome failed:", err.description ?? err.message);
      return;
    }
  }
  await deleteService(ctx, "join notice");
});

bot.on("message:left_chat_member", async (ctx) => {
  if (!WELCOME_TEXT || String(ctx.chat.id) !== CHAT_ID) return;
  await deleteService(ctx, "leave notice");
});

bot.command("chatid", (ctx) =>
  ctx.reply(`chat id: <code>${ctx.chat.id}</code>\nyour id: <code>${ctx.from?.id}</code>`, { parse_mode: "HTML" }),
);

// Owner-only, private chat only: swaps in a fresh bff.cookie after `bun run login`.
bot.command("session", async (ctx) => {
  if (ctx.chat.type !== "private" || String(ctx.from?.id) !== OWNER_ID) return;
  const value = ctx.match.trim();
  await ctx.deleteMessage().catch(() => {});
  if (!value) return ctx.reply("Формат: /session <cookie>");
  const previous = loadState();
  setCookie(value);
  try {
    const me = await getMe();
    previous.sessionAlerted = false;
    saveState(previous);
    await ctx.reply(`✅ Сессия обновлена: ${me.firstName} ${me.lastName}`);
  } catch (err) {
    await ctx.reply(`❌ Кука не подошла: ${err.message}`);
  }
});

bot.catch((err) => console.error(err));

// Optional contest countdown (CONTEST_URL, see README), posted with a screenshot
// of the contest page. Checked every minute so
// the "1 hour left" post isn't up to a whole LMS poll late; the contest JSON
// itself is refetched once per poll and right before posting.
const CONTEST_FILE = `${DATA_DIR}/contest.json`;
let contest = null;
let contestFetchedAt = 0;

async function fetchContest() {
  const res = await fetch(CONTEST_URL, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`contest ${CONTEST_URL} → ${res.status}`);
  contest = await res.json();
  contestFetchedAt = Date.now();
  return contest;
}

// Tries each photo source in turn; the post goes out as text if none works.
async function sendWithPhoto(text, ...photos) {
  for (const photo of photos) {
    try {
      const file = await photo();
      if (file) return await bot.api.sendPhoto(CHAT_ID, file, { caption: text, parse_mode: "HTML" });
    } catch (err) {
      console.error("contest photo failed:", err.description ?? err.message);
    }
  }
  await send(CHAT_ID, text);
}

const pageShot = (contest) => async () => {
  const jpeg = await screenshot(contest.url);
  return jpeg && new InputFile(jpeg, "contest.jpg");
};

// The result shows the winning card's own image (the future group avatar);
// a tie or a card without one falls back to a screenshot of the page.
function postResult(contest) {
  const [winner, ...tie] = winners(contest.entries);
  // Uploaded, not passed by URL: Telegram rejects some formats (webp) by link.
  const winnerImage = async () => winner?.imageUrl && !tie.length && new InputFile(new URL(winner.imageUrl));
  return sendWithPhoto(formatResult(contest), winnerImage, pageShot(contest));
}

async function contestTick() {
  const now = Date.now();
  if (now - contestFetchedAt >= POLL_MINUTES * 60_000) await fetchContest();
  const state = existsSync(CONTEST_FILE) ? JSON.parse(readFileSync(CONTEST_FILE, "utf8")) : {};
  const event = contestEvent(state, contest, now, CONTEST_REMIND_HOURS);
  if (event) {
    // Post the current standings, not the ones cached up to a poll ago. A
    // failed post leaves the state unsaved, so it's retried next minute.
    await fetchContest();
    if (event.type === "reminder") await sendWithPhoto(formatReminder(contest, event.hours), pageShot(contest));
    else await postResult(contest);
    console.log(new Date().toISOString(), `contest ${event.type}`, event.hours ?? "");
  }
  writeFileSync(CONTEST_FILE, JSON.stringify(state));
}

async function contestLoop() {
  try {
    await contestTick();
  } catch (err) {
    console.error(new Date().toISOString(), "contest:", err.message);
  }
  setTimeout(contestLoop, 60_000);
}

// Optional schedule topic (SCHEDULE_ICS_URL, see README). The calendar is
// polled every SCHEDULE_POLL_MINUTES for changes in the next SCHEDULE_DAYS;
// the minute timer only makes the morning post land on time.
const SCHEDULE_FILE = `${DATA_DIR}/schedule.json`;
const DAY_MS = 86_400_000;
// How far ahead the snapshot reaches, so a class moved from further out into
// the next few days reads as moved, not as new.
const SCHEDULE_HORIZON_MS = 60 * DAY_MS;
let scheduleFetchedAt = 0;

// SCHEDULE_EXCLUDE and SCHEDULE_SIGNUP only shape what gets posted. The
// snapshot keeps every class, so editing either list never reads as classes
// cancelled or added.
const hidden = (c) => SCHEDULE_EXCLUDE?.test(c.title);
const marked = (c) => (c && SCHEDULE_SIGNUP?.test(c.title) ? { ...c, signup: true } : c);

async function fetchSchedule(now) {
  const res = await fetch(SCHEDULE_ICS_URL, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`schedule calendar → ${res.status}`);
  const classes = parseSchedule(await res.text(), {
    from: now - DAY_MS,
    to: now + SCHEDULE_HORIZON_MS,
    organizer: SCHEDULE_ORGANIZER,
  });
  scheduleFetchedAt = now;
  return classes;
}

const sendSchedule = (text, extra = {}) =>
  bot.api.sendMessage(CHAT_ID, text, {
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(SCHEDULE_THREAD_ID && { message_thread_id: Number(SCHEDULE_THREAD_ID) }),
    ...extra,
  });

async function scheduleTick() {
  const now = Date.now();
  const today = dayKey(now);
  const state = existsSync(SCHEDULE_FILE) ? JSON.parse(readFileSync(SCHEDULE_FILE, "utf8")) : { classes: null };
  const dailyDue = state.daily?.date !== today && localTime(now) >= SCHEDULE_TIME;
  if (!dailyDue && now - scheduleFetchedAt < SCHEDULE_POLL_MINUTES * 60_000) return;

  const classes = await fetchSchedule(now);
  // The first run only takes a snapshot. State is saved right after the post,
  // so a failure further down can't repeat it.
  const changes = (state.classes ? diffSchedule(state, classes, now, SCHEDULE_DAYS * DAY_MS) : [])
    .filter((c) => !hidden(c.after ?? c.before))
    .map((c) => ({ ...c, before: marked(c.before), after: marked(c.after) }));
  if (changes.length) await sendSchedule(formatChanges(changes));
  state.classes = Object.fromEntries(classes.map((c) => [c.key, c]));
  state.until = now + SCHEDULE_HORIZON_MS;
  writeAtomic(SCHEDULE_FILE, JSON.stringify(state));

  // Today's post is pinned in the topic and follows changes during the day.
  const todays = classes.filter((c) => dayKey(c.start) === today && !hidden(c)).map(marked);
  const text = formatDay(todays, now);
  if (dailyDue) {
    const quiet = !todays.length;
    const msg = await sendSchedule(text, { disable_notification: quiet });
    const previous = state.daily?.messageId;
    state.daily = { date: today, messageId: msg.message_id, text };
    writeAtomic(SCHEDULE_FILE, JSON.stringify(state));
    await repin(msg.message_id, previous).catch((err) => console.error("schedule pin failed:", err.description));
  } else if (state.daily?.date === today && state.daily.messageId && state.daily.text !== text) {
    if (!(await editMessage(state.daily.messageId, text))) state.daily.messageId = null;
    state.daily.text = text;
    writeAtomic(SCHEDULE_FILE, JSON.stringify(state));
  }
  console.log(new Date().toISOString(), `schedule classes=${classes.length} changes=${changes.length}${dailyDue ? " daily" : ""}`);
}

async function scheduleLoop() {
  try {
    await scheduleTick();
  } catch (err) {
    console.error(new Date().toISOString(), "schedule:", err.message);
  }
  setTimeout(scheduleLoop, 60_000);
}

function pruneChatLog() {
  const dropped = chatLog.prune(Date.now() - SUMMARY_DAYS * DAY_MS);
  if (dropped) console.log(new Date().toISOString(), `chat log: dropped ${dropped} old messages`);
}

// PUBLIC_URL turns on a tiny web server: the deadlines feed and a page with
// subscribe links. The feed is the file the last LMS poll wrote.
const FEED_FILE = `${DATA_DIR}/deadlines.ics`;

function serve() {
  const page = subscribePage(FEED_URL);
  const feedHeaders = {
    "content-type": "text/calendar; charset=utf-8",
    "cache-control": FEED_TOKEN ? "private, max-age=300" : "public, max-age=300",
  };
  Bun.serve({
    port: Number(process.env.PORT || 3000),
    fetch(req) {
      const url = new URL(req.url);
      const route = calendarRoute(url.pathname, url.searchParams.get("token"), FEED_TOKEN);
      if (route === "feed") {
        if (!existsSync(FEED_FILE)) return new Response("Календарь ещё собирается, попробуй через минуту", { status: 503 });
        return new Response(Bun.file(FEED_FILE), { headers: feedHeaders });
      }
      if (route === "page") return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
      return new Response("Not found", { status: 404 });
    },
  });
  // The token is the secret. Leave it out of the logs.
  console.log(FEED_TOKEN ? "calendar feed on (secret link)" : `calendar feed at ${FEED_URL}`);
}

async function loop() {
  try {
    await tick();
  } catch (err) {
    console.error(new Date().toISOString(), err.message);
  }
  setTimeout(loop, POLL_MINUTES * 60_000);
}

const commands = [
  { command: "deadlines", description: "Ближайшие дедлайны" },
  { command: "remind", description: "Напоминания о дедлайнах в личку" },
  ...(SUMMARY ? [{ command: "summary", description: "Что было в чате" }] : []),
  { command: "help", description: "Что умеет бот" },
];
await bot.api.setMyCommands(commands);
// Chat-administrator scope replaces the default list for admins of this group,
// so the everyday commands have to be repeated here.
if (CHAT_ID) {
  await bot.api
    .setMyCommands(
      [
        ...commands,
        { command: "raffle", description: "Розыгрыш: /raffle приз | winners=2 | ends=2h" },
        { command: "draw", description: "Подвести итог розыгрыша" },
        { command: "cancelraffle", description: "Отменить розыгрыш" },
        { command: "raffle_participants", description: "Кто участвует в розыгрыше" },
      ],
      { scope: { type: "chat_administrators", chat_id: Number(CHAT_ID) } },
    )
    .catch((err) => console.error("raffle commands:", err.description ?? err.message));
}
if (!CHAT_ID) console.warn("CHAT_ID is not set: add the bot to the group, send /chatid, put the id in .env");
if (PUBLIC_URL) serve();
loop();
if (CHAT_ID) raffleLoop();
if (CONTEST_URL && CHAT_ID) contestLoop();
if (SCHEDULE_ICS_URL && CHAT_ID) scheduleLoop();
if (VIDEO_THREAD_ID && CHAT_ID) {
  updateYtDlp();
  setInterval(updateYtDlp, 86_400_000);
}
if (SUMMARY) {
  pruneChatLog();
  setInterval(pruneChatLog, DAY_MS);
}
bot.start({ onStart: (me) => console.log(`@${me.username} started`) });
