import { escape } from "./format.mjs";

function memberLink(user) {
  const name = escape(user.first_name || user.username || "участник");
  return `<a href="tg://user?id=${user.id}">${name}</a>`;
}

// The text the bot posts when someone joins, or null when welcome is off
// or every new member is a bot. `{names}` is replaced with the people who
// joined. Without it, a greeting line is added in front. `\n` in the
// configured text is a line break: env files are single-line.
export function welcomeMessage(members, template) {
  const text = template?.trim();
  if (!text) return null;
  const people = (members ?? []).filter((m) => m && !m.is_bot);
  if (!people.length) return null;
  const names = people.map(memberLink).join(", ");
  const body = text.replaceAll("\\n", "\n");
  if (text.includes("{names}")) return body.replaceAll("{names}", names);
  return `👋 ${names}\n\n${body}`;
}
