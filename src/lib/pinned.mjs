// The pinned deadline summary is edited in place after every LMS poll.
// Telegram refuses to edit a message older than about 48 hours ("message
// can't be edited"). Forgetting the id and waiting for the next /deadlines
// leaves the stale pin up and adds a second one beside it.

// "ok": edited, or the text was already the same.
// "replace": this message will never accept an edit (too old, or gone).
// "retry": something else failed. Try the same message next poll.
export function editOutcome(reason) {
  if (!reason || /not modified/.test(reason)) return "ok";
  if (/not found|can't be edited/.test(reason)) return "replace";
  return "retry";
}

// `edit` returns an editOutcome. On "replace", post a fresh summary, pin it
// (the pin call also unpins the previous one) and drop the old message.
// Returns the message id to keep.
export async function refreshPinnedSummary({ messageId, text, edit, post, pin, drop }) {
  if (!messageId) return null;
  if ((await edit(messageId, text)) !== "replace") return messageId;
  const fresh = await post(text);
  await pin(fresh, messageId);
  await drop(messageId);
  return fresh;
}
