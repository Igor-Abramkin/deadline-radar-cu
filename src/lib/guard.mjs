const OWN_COMMANDS = new Set(["start", "help", "deadlines", "summary", "chatid", "session", "remind"]);

// Decides what to do with an incoming command: `remove` deletes the message,
// `run` lets the handler answer. Mutates `lastRun` (key → timestamp).
//
// In the group every command message is removed (the deadlines topic is closed,
// so people type commands elsewhere and the answer goes to the topic), repeats
// within the cooldown are ignored, and /session never runs there because it
// carries the LMS cookie. The owner has no cooldown and doesn't use up anyone
// else's; /chatid and /session are owner-only. /summary and /remind always
// run: each answers one person in private, and /summary keeps a limit of its
// own, counted only when a summary is really written.
//
// In any other group the bot does nothing. In a private chat /deadlines,
// /help and /remind still reach the handler, which checks group membership.
// With no CHAT_ID configured yet, commands still run, so /chatid during
// setup keeps working.
export function guardCommand(msg, lastRun, cfg) {
  const m = msg.text?.match(/^\/([a-z_]+)(?:@(\w+))?(?:\s|$)/i);
  if (!m) return null;
  const command = m[1].toLowerCase();
  if (!OWN_COMMANDS.has(command)) return null;
  if (m[2] && m[2].toLowerCase() !== cfg.botUsername.toLowerCase()) return null;

  const inGroup = Boolean(cfg.chatId) && String(msg.chatId) === cfg.chatId;
  const isPrivate = msg.chatType === "private";
  const isOwner = String(msg.userId) === cfg.ownerId;
  if (!inGroup && !isPrivate) {
    if (!cfg.chatId) return { command, remove: false, run: true };
    if (command === "chatid" && isOwner) return { command, remove: false, run: true };
    return { command, remove: false, run: false };
  }
  if (command === "summary" || command === "remind") return { command, remove: inGroup, run: true };
  if (command === "session") return { command, remove: inGroup, run: !inGroup && isOwner };
  if (command === "chatid" && !isOwner) return { command, remove: inGroup, run: false };
  if (isOwner) return { command, remove: inGroup, run: true };

  const key = inGroup ? `group:${command}` : `user:${msg.userId}:${command}`;
  const cooldown = inGroup ? cfg.groupCooldownMs : cfg.privateCooldownMs;
  const onCooldown = msg.now - (lastRun.get(key) ?? -Infinity) < cooldown;
  if (!onCooldown) lastRun.set(key, msg.now);

  return { command, remove: inGroup, run: !onCooldown };
}
