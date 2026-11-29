import { randomBytes, timingSafeEqual } from "node:crypto";

// FEED_TOKEN empty: the feed stays at /deadlines.ics, so a calendar that
// subscribed before the token existed keeps updating.
// FEED_TOKEN set: the same file is served at /<token>/deadlines.ics and at
// /deadlines.ics?token=<token>. The bare paths answer 404.

export function newFeedToken() {
  return randomBytes(18).toString("base64url");
}

export function feedPaths(token) {
  if (!token) return { page: "/", feed: "/deadlines.ics" };
  const enc = encodeURIComponent(token);
  return { page: `/${enc}/`, feed: `/${enc}/deadlines.ics` };
}

function tokenMatches(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function decodeSeg(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

// "feed" | "page" | null. `queryToken` is the `token` query parameter.
export function calendarRoute(pathname, queryToken, expected) {
  if (!expected) {
    if (pathname === "/deadlines.ics") return "feed";
    if (pathname === "/") return "page";
    return null;
  }
  if (pathname === "/deadlines.ics") return tokenMatches(queryToken, expected) ? "feed" : null;
  if (pathname === "/") return tokenMatches(queryToken, expected) ? "page" : null;

  const file = pathname.match(/^\/([^/]+)\/deadlines\.ics$/);
  if (file) {
    const token = decodeSeg(file[1]);
    return token && tokenMatches(token, expected) ? "feed" : null;
  }
  const page = pathname.match(/^\/([^/]+)\/?$/);
  if (page) {
    const token = decodeSeg(page[1]);
    return token && tokenMatches(token, expected) ? "page" : null;
  }
  return null;
}
