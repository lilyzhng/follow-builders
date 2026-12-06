// ============================================================================
// Follow Builders — Circle (pure logic)
// ============================================================================
// Ranks the people who interact with one account and works out who is owed a
// reply. No network or file access here, so it can be unit tested.
// ============================================================================

import { createHmac, randomBytes } from 'crypto';

const DAY_MS = 86400 * 1000;
export const INBOUND_KINDS = ['reply', 'quote', 'repost', 'like'];

const key = (h) => String(h || '').toLowerCase();

// events: [{ handle, kind, at (ISO string or null), text?, url? }]
// Reposts and likes carry no timestamp from the API, so they take the time of
// the tweet they were made on (passed in as `at`).
export function aggregateInbound(events, { now, weekDays, exclude = [] }) {
  const skip = new Set(exclude.map(key));
  const people = new Map();
  for (const e of events) {
    const k = key(e.handle);
    if (!k || skip.has(k) || !INBOUND_KINDS.includes(e.kind)) continue;
    if (!people.has(k)) {
      people.set(k, {
        handle: e.handle,
        inbound: { reply: 0, quote: 0, repost: 0, like: 0, total: 0, week: 0 },
        weekCounts: { reply: 0, quote: 0, repost: 0, like: 0 },
        lastInteraction: null,
      });
    }
    const p = people.get(k);
    const ts = e.at ? Date.parse(e.at) : NaN;
    const recent = Number.isFinite(ts) && now - ts <= weekDays * DAY_MS;
    p.inbound[e.kind]++;
    p.inbound.total++;
    if (recent) { p.inbound.week++; p.weekCounts[e.kind]++; }
    const worded = e.kind === 'reply' || e.kind === 'quote';
    if (worded && Number.isFinite(ts) && (!p.lastInteraction || ts > Date.parse(p.lastInteraction.at))) {
      p.lastInteraction = { kind: e.kind, text: e.text || '', url: e.url || null, at: e.at };
    }
  }
  return people;
}

// A person's points: every interaction counts once at its weight, and the ones
// from the last week count again times (recentMultiplier - 1).
export function scorePerson(person, { weights, recentMultiplier }) {
  let score = 0;
  for (const kind of INBOUND_KINDS) {
    const w = weights[kind] || 0;
    score += w * person.inbound[kind] + w * (recentMultiplier - 1) * person.weekCounts[kind];
  }
  return score;
}

// outbound: { handleLower: { total, week } } — how often the account replied
// to, quoted or reposted each person.
export function rankCircle(people, outbound, opts) {
  const rows = [...people.values()].map((p) => {
    const out = outbound[key(p.handle)] || { total: 0, week: 0 };
    return {
      handle: p.handle,
      score: scorePerson(p, opts),
      inbound: p.inbound,
      outbound: out,
      owed: p.inbound.reply + p.inbound.quote - out.total,
      lastInteraction: p.lastInteraction,
    };
  });
  rows.sort((a, b) => b.score - a.score || b.inbound.week - a.inbound.week || a.handle.localeCompare(b.handle));
  return rows;
}

// Tally the account's own tweets into per-person outbound counts and the set
// of tweet ids it has already replied to.
// ownTweets: [{ kind: 'reply'|'quote'|'retweet'|'post', createdAt, targetHandle, targetTweetId }]
export function tallyOutbound(ownTweets, { now, weekDays, self }) {
  const outbound = {};
  const repliedTo = new Set();
  for (const t of ownTweets) {
    if (t.kind === 'reply' && t.targetTweetId) repliedTo.add(t.targetTweetId);
    const k = key(t.targetHandle);
    if (t.kind === 'post' || !k || k === key(self)) continue;
    if (!outbound[k]) outbound[k] = { total: 0, week: 0 };
    outbound[k].total++;
    if (now - Date.parse(t.createdAt) <= weekDays * DAY_MS) outbound[k].week++;
  }
  return { outbound, repliedTo };
}

// Where a relationship stands over the window. A touch is a reply, quote,
// repost or like; a like is a lighter touch but it still answers one.
//   well     both sides touched at least twice
//   owe      they touched more than the account did
//   reaching the account touched at least as much as they did (they have not matched it yet)
//   quiet    nothing either way in the window, but connected (mutual or earlier history)
// Returns null for someone with no activity and no connection.
// row: { inbound, outbound: { total }, myLikes, mutual, history }
const theirWords = (r) => r.inbound.reply + r.inbound.quote + r.inbound.repost;
const theirTouches = (r) => theirWords(r) + r.inbound.like;
const myTouches = (r) => r.outbound.total + (r.myLikes || 0);

export function classify(row) {
  const theirs = theirTouches(row);
  const mine = myTouches(row);
  if (theirs >= 2 && mine >= 2) return 'well';
  if (theirs > mine) return 'owe';
  if (mine > 0) return 'reaching';
  return row.mutual || row.history > 0 ? 'quiet' : null;
}

// What would even things out for someone who is owed: words if they used words
// the account has not answered with words, otherwise a like is enough.
export function nextMove(row) {
  return theirWords(row) > row.outbound.total ? 'reply' : 'like';
}

const byFollowers = (a, b) => (b.followers ?? -1) - (a.followers ?? -1) || b.score - a.score || a.handle.localeCompare(b.handle);
// How much someone has ever shown up: all-time replies plus this window's quotes and reposts.
const warmth = (r) => (r.history || 0) + r.inbound.quote + r.inbound.repost;

// A stranger's single touch: no follow either way, no earlier history, one reply/quote/
// repost/like, and the account never touched them. A viral post brings hundreds of these
// (mostly pile-ons); they are not people reaching out, so they stay off every tab.
export function isDriveBy(r) {
  return !r.followsYou && !r.youFollow && !r.mutual && (r.history || 0) <= 1
    && theirTouches(r) <= 1 && myTouches(r) === 0;
}

// Builds the page's tabs from rows carrying { status, followers, score, history, inbound, outbound }.
//   big       accounts over bigAccountFollowers with a real connection (they showed up at
//             least once, or are a mutual), warmest first: the realistic ones to deepen
//   owe       people owed words before people owed a like, biggest accounts first
//   reaching  the ones the account put the most words into first
//   quiet     the ones who used to show up most first
//   well      highest score first, any size
// owe, reaching and quiet hide accounts under minFollowers. Returns each tab's top
// handles and its full count.
export function buildTabs(rows, { listSize, minFollowers, bigAccountFollowers }) {
  const known = rows.filter((r) => r.status && !isDriveBy(r));
  const sized = (r) => (r.followers ?? 0) >= minFollowers;
  const connected = (r) => r.mutual || warmth(r) > 0 || theirTouches(r) > 0;
  const lists = {
    big: known.filter((r) => (r.followers ?? 0) >= bigAccountFollowers && connected(r))
      .sort((a, b) => warmth(b) - warmth(a) || byFollowers(a, b)),
    owe: known.filter((r) => r.status === 'owe' && sized(r))
      .sort((a, b) => (nextMove(a) === 'reply' ? 0 : 1) - (nextMove(b) === 'reply' ? 0 : 1) || byFollowers(a, b)),
    reaching: known.filter((r) => r.status === 'reaching' && sized(r))
      .sort((a, b) => b.outbound.total - a.outbound.total || byFollowers(a, b)),
    quiet: known.filter((r) => r.status === 'quiet' && sized(r))
      .sort((a, b) => (b.history || 0) - (a.history || 0) || byFollowers(a, b)),
    well: known.filter((r) => r.status === 'well').sort((a, b) => b.score - a.score || byFollowers(a, b)),
  };
  const tabs = {};
  const counts = {};
  for (const [name, list] of Object.entries(lists)) {
    tabs[name] = list.slice(0, listSize).map((r) => r.handle);
    counts[name] = list.length;
  }
  return { tabs, counts };
}

// Newest first: a reply lands best on a fresh tweet.
export function pickTweets(tweets, { limit, repliedTo = new Set(), liked = new Set() }) {
  return [...tweets]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, limit)
    .map((t) => ({ ...t, alreadyReplied: repliedTo.has(t.id), alreadyLiked: liked.has(t.id) }));
}

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

// OAuth 1.0a header for a GET request (needed for the likes endpoint).
export function oauth1Header(url, creds, { nonce, timestamp } = {}) {
  const u = new URL(url);
  const oauth = {
    oauth_consumer_key: creds.apiKey,
    oauth_nonce: nonce || randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(timestamp || Math.floor(Date.now() / 1000)),
    oauth_token: creds.accessToken,
    oauth_version: '1.0',
  };
  const params = [...Object.entries(oauth), ...u.searchParams.entries()]
    .map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const base = ['GET', enc(u.origin + u.pathname), enc(params)].join('&');
  const signingKey = `${enc(creds.apiSecret)}&${enc(creds.accessSecret)}`;
  oauth.oauth_signature = createHmac('sha1', signingKey).update(base).digest('base64');
  return 'OAuth ' + Object.entries(oauth).map(([k, v]) => `${enc(k)}="${enc(v)}"`).join(', ');
}

// The daily twitter-eval snapshot fills twitter_reachbacks. Warn when it has not
// run for more than maxDays (default 2: one missed night plus cron drift).
export function snapshotStaleError(capturedAt, now, maxDays = 2) {
  const at = capturedAt ? Date.parse(capturedAt) : NaN;
  if (Number.isFinite(at) && now - at <= maxDays * 86400 * 1000) return null;
  return `Replies may be missing: the daily twitter-eval snapshot last ran ${capturedAt || 'never'}.`;
}
