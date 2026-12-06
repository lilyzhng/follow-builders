#!/usr/bin/env node

// ============================================================================
// Follow Builders — Circle
// ============================================================================
// Sorts the people around one account into relationship tabs (going well, owed
// a reply, still reaching out, gone quiet, big accounts) and pulls their recent
// posts so there is something concrete to reply to. Writes feed-circle.json.
//
// Usage: node generate-circle.js [--output ../feed-circle.json]
//                                [--tweets-only] [--raw <file>]
//   --tweets-only  keep the people already in the feed, refresh only their posts
//                  (the daily run; no like, repost or quote lookups)
//   --raw <file>   replay the collected X data from <file> if it exists, else
//                  collect it and save it there (debugging without new X reads)
// Env:   X_BEARER_TOKEN (required)
//        CIRCLE_EXCLUDE (optional, comma-separated handles to leave out)
//        TWITTER_API_KEY, TWITTER_API_SECRET, TWITTER_ACCESS_TOKEN,
//        TWITTER_ACCESS_SECRET (optional, all four needed to read likes)
//
// Replies and mentions come from the twitter_reachbacks table that the daily
// twitter-eval snapshot already fills, so they cost no extra X API reads.
// ============================================================================

import { readFile, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import {
  aggregateInbound, rankCircle, tallyOutbound, pickTweets, classify, nextMove, buildTabs, oauth1Header,
  snapshotStaleError,
} from './circle-lib.js';

const X_API_BASE = 'https://api.x.com/2';
const DAY_MS = 86400 * 1000;
const MAX_RATE_WAIT_MS = 16 * 60 * 1000;
const MAX_FOLLOWER_LOOKUPS = 300;
const MY_LIKES_PAGES = 3;
const SCRIPT_DIR = decodeURIComponent(new URL('.', import.meta.url).pathname);

const args = process.argv.slice(2);
const argValue = (flag, fallback) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : fallback; };
const OUTPUT = argValue('--output', join(SCRIPT_DIR, '..', 'feed-circle.json'));
const RAW_PATH = argValue('--raw', null);
const TWEETS_ONLY = args.includes('--tweets-only');

const readJson = async (rel) => JSON.parse(await readFile(join(SCRIPT_DIR, '..', rel), 'utf-8'));
const config = await readJson('config/circle.json');

const BEARER = process.env.X_BEARER_TOKEN;
if (!BEARER) { console.error('X_BEARER_TOKEN is not set'); process.exit(1); }
const OAUTH = {
  apiKey: process.env.TWITTER_API_KEY,
  apiSecret: process.env.TWITTER_API_SECRET,
  accessToken: process.env.TWITTER_ACCESS_TOKEN,
  accessSecret: process.env.TWITTER_ACCESS_SECRET,
};
const HAS_OAUTH = Object.values(OAUTH).every(Boolean);

const NOW = Date.now();
const windowStart = new Date(NOW - config.windowDays * DAY_MS).toISOString();
const weekStart = new Date(NOW - config.weekDays * DAY_MS).toISOString();
const errors = [];
const lower = (s) => String(s || '').toLowerCase();
const USER_FIELDS = 'user.fields=name,description,profile_image_url,public_metrics';

// -- X API -------------------------------------------------------------------

// On a rate limit, wait for the window X reports and try once more. The job
// has no deadline, and a skipped call would silently undercount people.
async function xGet(path, { userContext = false, retried = false } = {}) {
  const url = `${X_API_BASE}${path}`;
  const auth = userContext ? oauth1Header(url, OAUTH) : `Bearer ${BEARER}`;
  const res = await fetch(url, { headers: { Authorization: auth } });
  if (res.status === 429 && !retried) {
    const reset = Number(res.headers.get('x-rate-limit-reset')) * 1000;
    const waitMs = Math.max(reset - Date.now(), 0) + 5000;
    if (Number.isFinite(waitMs) && waitMs <= MAX_RATE_WAIT_MS) {
      console.error(`Rate limited on ${path.split('?')[0]}; waiting ${Math.round(waitMs / 1000)}s`);
      await new Promise((r) => setTimeout(r, waitMs));
      return xGet(path, { userContext, retried: true });
    }
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`X HTTP ${res.status} on ${path.split('?')[0]} ${body.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function xPages(path, { maxPages, userContext = false }) {
  const pages = [];
  let token = null;
  for (let i = 0; i < maxPages; i++) {
    const data = await xGet(token ? `${path}&pagination_token=${token}` : path, { userContext });
    pages.push(data);
    token = data.meta?.next_token;
    if (!token) break;
  }
  return pages;
}

// -- Supabase (read only, publishable key) -----------------------------------

async function sbAll(query) {
  const { url, publishableKey } = config.supabase;
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const res = await fetch(`${url}/rest/v1/${query}&limit=1000&offset=${offset}`, {
      headers: { apikey: publishableKey, Authorization: `Bearer ${publishableKey}` },
    });
    if (!res.ok) throw new Error(`Supabase HTTP ${res.status} on ${query.split('?')[0]}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < 1000) break;
  }
  return rows;
}

// -- Collect -----------------------------------------------------------------

async function fetchMe() {
  const me = (await xGet(`/users/by/username/${config.handle}?user.fields=public_metrics`)).data;
  if (!me) { console.error(`User @${config.handle} not found`); process.exit(1); }
  return me;
}

async function fetchOwnTweets(me, since) {
  const pages = await xPages(
    `/users/${me.id}/tweets?max_results=100&start_time=${since}` +
    `&tweet.fields=created_at,public_metrics,referenced_tweets,in_reply_to_user_id` +
    `&expansions=in_reply_to_user_id,referenced_tweets.id.author_id&user.fields=username`,
    { maxPages: 10 },
  );
  const out = [];
  for (const page of pages) {
    const users = Object.fromEntries((page.includes?.users || []).map((u) => [u.id, u.username]));
    const refAuthors = Object.fromEntries((page.includes?.tweets || []).map((t) => [t.id, users[t.author_id]]));
    for (const t of page.data || []) {
      const refs = t.referenced_tweets || [];
      const ref = (type) => refs.find((r) => r.type === type)?.id || null;
      const kind = ref('retweeted') ? 'retweet' : (t.in_reply_to_user_id || ref('replied_to')) ? 'reply' : ref('quoted') ? 'quote' : 'post';
      const targetHandle = kind === 'reply'
        ? users[t.in_reply_to_user_id] || refAuthors[ref('replied_to')] || null
        : refAuthors[ref('retweeted') || ref('quoted')] || null;
      out.push({
        id: t.id,
        kind,
        createdAt: t.created_at,
        targetHandle,
        targetTweetId: ref('replied_to'),
        likes: t.public_metrics?.like_count || 0,
        reposts: t.public_metrics?.retweet_count || 0,
        quotes: t.public_metrics?.quote_count || 0,
      });
    }
  }
  return out;
}

// Every stored reply or mention, all time: the window's ones become events, the
// rest tell us who used to show up.
async function fetchMentions() {
  const rows = await sbAll(
    'twitter_reachbacks?select=tweet_id,author_handle,author_followers,text,created_at&order=created_at.desc',
  );
  // Judge staleness by when the snapshot last ran, not by the newest mention:
  // a quiet week with no mentions is real data, not a broken snapshot.
  const [latest] = await sbAll('twitter_daily?select=captured_at&order=captured_at.desc');
  const stale = snapshotStaleError(latest?.captured_at, NOW);
  if (stale) errors.push(stale);
  return rows;
}

// Reposts, quotes and likes on the account's own most-engaged posts. Also
// records the follower count of everyone seen, into followerCounts.
async function fetchEngagementEvents(me, ownTweets, seenIds, followerCounts) {
  const events = [];
  const note = (u) => { followerCounts[lower(u.username)] = u.public_metrics?.followers_count ?? null; };
  const originals = ownTweets.filter((t) => t.kind === 'post' || t.kind === 'quote');
  const top = (field) => originals.filter((t) => t[field] > 0).sort((a, b) => b[field] - a[field]).slice(0, config.engagementTweetCap);
  const guarded = async (label, tweet, fn) => {
    try { await fn(); } catch (e) { errors.push(`${label} for tweet ${tweet.id}: ${e.message}`); }
  };

  for (const t of top('reposts')) {
    await guarded('reposts', t, async () => {
      const pages = await xPages(`/tweets/${t.id}/retweeted_by?max_results=100&user.fields=public_metrics`, { maxPages: 3 });
      for (const u of pages.flatMap((p) => p.data || [])) { note(u); events.push({ handle: u.username, kind: 'repost', at: t.createdAt }); }
    });
  }

  for (const t of top('quotes')) {
    await guarded('quotes', t, async () => {
      const pages = await xPages(
        `/tweets/${t.id}/quote_tweets?max_results=100&tweet.fields=created_at,referenced_tweets&expansions=author_id&user.fields=public_metrics`,
        { maxPages: 2 },
      );
      for (const page of pages) {
        const users = Object.fromEntries((page.includes?.users || []).map((u) => [u.id, u]));
        for (const q of page.data || []) {
          const author = users[q.author_id];
          // The endpoint also returns plain reposts of a quote; those are already counted as reposts.
          const isRepost = (q.referenced_tweets || []).some((r) => r.type === 'retweeted');
          if (!author || isRepost || seenIds.has(q.id)) continue;
          note(author);
          events.push({ handle: author.username, kind: 'quote', at: q.created_at, text: q.text, url: `https://x.com/${author.username}/status/${q.id}` });
        }
      }
    });
  }

  if (HAS_OAUTH) {
    for (const t of top('likes')) {
      await guarded('likes', t, async () => {
        const pages = await xPages(`/tweets/${t.id}/liking_users?max_results=100&user.fields=public_metrics`, { maxPages: 3, userContext: true });
        for (const u of pages.flatMap((p) => p.data || [])) { note(u); events.push({ handle: u.username, kind: 'like', at: t.createdAt }); }
      });
    }
  }
  return events.filter((e) => lower(e.handle) !== lower(me.username));
}

async function fetchFollowerHandles() {
  const rows = await sbAll('twitter_followers?select=handle,last_seen&order=handle');
  const newest = rows.map((r) => r.last_seen).filter(Boolean).sort().pop();
  if (!newest) { errors.push('No stored followers: cannot mark who follows the account.'); return []; }
  // Keep anyone seen in the two days before the latest snapshot, so one partial snapshot does not drop real followers.
  const floor = new Date(Date.parse(newest) - 2 * DAY_MS).toISOString().slice(0, 10);
  return rows.filter((r) => r.last_seen >= floor).map((r) => lower(r.handle));
}

async function fetchProfiles(handles) {
  const profiles = {};
  for (let i = 0; i < handles.length; i += 100) {
    const data = await xGet(`/users/by?usernames=${handles.slice(i, i + 100).join(',')}&${USER_FIELDS}`);
    for (const u of data.data || []) profiles[lower(u.username)] = u;
  }
  return profiles;
}

// Everything the ranking needs, gathered once. Saved to --raw for replay.
async function collect() {
  const me = await fetchMe();
  const ownTweets = await fetchOwnTweets(me, windowStart);
  const mentions = await fetchMentions();
  const followerCounts = {};
  for (const m of mentions) followerCounts[lower(m.author_handle)] ??= m.author_followers ?? null;
  const windowMentions = mentions.filter((m) => m.created_at >= windowStart);
  const engagementEvents = await fetchEngagementEvents(me, ownTweets, new Set(windowMentions.map((m) => m.tweet_id)), followerCounts);
  const followerHandles = await fetchFollowerHandles();
  const followingPages = await xPages(`/users/${me.id}/following?max_results=1000&${USER_FIELDS}`, { maxPages: 5 });
  const profiles = Object.fromEntries(followingPages.flatMap((p) => p.data || []).map((u) => [lower(u.username), u]));
  return { ownTweets, mentions, engagementEvents, followerCounts, followerHandles, following: Object.keys(profiles), profiles };
}

// The account's own recent likes (needs user keys): who it liked, and which tweets.
// X returns the newest likes first but no like time, so the tweet's own date stands in.
async function fetchMyLikes(me) {
  if (!HAS_OAUTH) return { byHandle: {}, names: {}, tweetIds: new Set() };
  const pages = await xPages(
    `/users/${me.id}/liked_tweets?max_results=100&tweet.fields=created_at,author_id&expansions=author_id&user.fields=username`,
    { maxPages: MY_LIKES_PAGES, userContext: true },
  );
  const byHandle = {};
  const names = {};
  const tweetIds = new Set();
  for (const page of pages) {
    const users = Object.fromEntries((page.includes?.users || []).map((u) => [u.id, u.username]));
    for (const t of page.data || []) {
      tweetIds.add(t.id);
      const h = lower(users[t.author_id]);
      if (!h || h === lower(config.handle) || t.created_at < windowStart) continue;
      names[h] = users[t.author_id];
      byHandle[h] = (byHandle[h] || 0) + 1;
    }
  }
  return { byHandle, names, tweetIds };
}

async function fetchRecentTweets(person, repliedTo, liked) {
  const data = await xGet(
    `/users/${person.id}/tweets?max_results=10&exclude=replies,retweets&start_time=${weekStart}` +
    `&tweet.fields=created_at,public_metrics,note_tweet`,
  );
  const tweets = (data.data || []).map((t) => ({
    id: t.id,
    text: t.note_tweet?.text || t.text,
    createdAt: t.created_at,
    url: `https://x.com/${person.handle}/status/${t.id}`,
    likes: t.public_metrics?.like_count || 0,
    replies: t.public_metrics?.reply_count || 0,
    views: t.public_metrics?.impression_count || 0,
  }));
  return pickTweets(tweets, { limit: config.tweetsPerPerson, repliedTo, liked });
}

async function attachTweets(people, repliedTo, liked) {
  for (const person of people) {
    if (!person.id) continue;
    try { person.tweets = await fetchRecentTweets(person, repliedTo, liked); }
    catch (e) { errors.push(`@${person.handle} tweets: ${e.message}`); }
  }
}

async function save(feed) {
  feed.errors = errors.length ? errors : null;
  await writeFile(OUTPUT, JSON.stringify(feed, null, 2));
}

// -- Daily: refresh posts only -----------------------------------------------

if (TWEETS_ONLY) {
  const feed = JSON.parse(await readFile(OUTPUT, 'utf-8'));
  const me = await fetchMe();
  const { repliedTo } = tallyOutbound(await fetchOwnTweets(me, weekStart), { now: NOW, weekDays: config.weekDays, self: config.handle });
  await attachTweets(feed.people, repliedTo, (await fetchMyLikes(me)).tweetIds);
  feed.tweetsAt = new Date(NOW).toISOString();
  await save(feed);
  console.error(`Circle: refreshed posts for ${feed.people.length} people` + (errors.length ? `, ${errors.length} warnings` : ''));
  process.exit(0);
}

// -- Weekly: rebuild the tabs ------------------------------------------------

let raw;
if (RAW_PATH && existsSync(RAW_PATH)) {
  raw = JSON.parse(await readFile(RAW_PATH, 'utf-8'));
} else {
  raw = await collect();
  if (RAW_PATH) await writeFile(RAW_PATH, JSON.stringify(raw));
}
const { ownTweets, mentions, engagementEvents, followerCounts, profiles } = raw;
const myLikes = await fetchMyLikes(await fetchMe());

// CIRCLE_EXCLUDE (comma-separated handles) adds to the list without naming anyone in this public repo.
const privateExclude = (process.env.CIRCLE_EXCLUDE || '').split(',').map((h) => h.trim()).filter(Boolean);
const excluded = new Set([...config.exclude, ...privateExclude, config.handle].map(lower));
const replyEvents = mentions.filter((m) => m.created_at >= windowStart).map((m) => ({
  handle: m.author_handle,
  kind: 'reply',
  at: m.created_at,
  text: m.text,
  url: `https://x.com/${m.author_handle}/status/${m.tweet_id}`,
}));
const history = {};
for (const m of mentions) history[lower(m.author_handle)] = (history[lower(m.author_handle)] || 0) + 1;

const scoring = { now: NOW, weekDays: config.weekDays, weights: config.weights, recentMultiplier: config.recentMultiplier };
const inbound = aggregateInbound([...replyEvents, ...engagementEvents], { ...scoring, exclude: [...excluded] });
const { outbound, repliedTo } = tallyOutbound(ownTweets, { now: NOW, weekDays: config.weekDays, self: config.handle });
const ranked = rankCircle(inbound, outbound, scoring);

const followers = new Set(raw.followerHandles);
const following = new Set(raw.following);
const defaults = await readJson('config/default-sources.json');
const extras = await readJson('config/extra-sources.json');
const digestHandles = new Set([...(defaults.x_accounts || []), ...(extras.x_accounts || [])].map((a) => lower(a.handle)));

// Add the people with no inbound activity in the window: those the account
// reached out to, its mutuals, and anyone who replied before the window.
const cased = {};
for (const t of ownTweets) if (t.targetHandle) cased[lower(t.targetHandle)] = t.targetHandle;
for (const m of mentions) cased[lower(m.author_handle)] = m.author_handle;
Object.assign(cased, myLikes.names);
for (const [h, u] of Object.entries(profiles)) cased[h] = u.username;
const rankedHandles = new Set(ranked.map((r) => lower(r.handle)));
const mutualHandles = [...following].filter((h) => followers.has(h));
const silent = [...new Set([...Object.keys(outbound), ...Object.keys(myLikes.byHandle), ...Object.keys(history), ...mutualHandles])]
  .filter((h) => !rankedHandles.has(h) && !excluded.has(h))
  .map((h) => ({
    handle: cased[h] || h,
    score: 0,
    inbound: { reply: 0, quote: 0, repost: 0, like: 0, total: 0, week: 0 },
    outbound: outbound[h] || { total: 0, week: 0 },
    owed: 0,
    lastInteraction: null,
  }));

// Follower counts decide the tabs. Look up the ones no earlier call returned.
const followerOf = (h) => profiles[h]?.public_metrics?.followers_count ?? followerCounts[h] ?? null;
const worded = (r) => r.inbound.reply + r.inbound.quote + r.inbound.repost + r.outbound.total + (myLikes.byHandle[lower(r.handle)] || 0);
const unknown = [...ranked, ...silent].filter((r) => worded(r) > 0).map((r) => lower(r.handle))
  .filter((h) => followerOf(h) == null).slice(0, MAX_FOLLOWER_LOOKUPS);
Object.assign(profiles, await fetchProfiles(unknown));

const rows = [...ranked, ...silent].map((row) => {
  const h = lower(row.handle);
  const followsYou = followers.has(h);
  const youFollow = following.has(h);
  const mutual = followsYou && youFollow;
  return {
    ...row,
    followsYou,
    youFollow,
    mutual,
    inDigest: digestHandles.has(h),
    followers: followerOf(h),
    history: history[h] || 0,
    myLikes: myLikes.byHandle[h] || 0,
  };
}).map((row) => {
  const status = classify(row);
  return { ...row, status, move: status === 'owe' ? nextMove(row) : null };
});

const { tabs, counts } = buildTabs(rows, config);
const shownHandles = new Set(Object.values(tabs).flat().map(lower));
const shown = rows.filter((r) => shownHandles.has(lower(r.handle)));
Object.assign(profiles, await fetchProfiles(shown.map((r) => lower(r.handle)).filter((h) => !profiles[h])));

// An account that no longer resolves (suspended, renamed or deleted) is left out.
const feedPeople = shown.filter((row) => profiles[lower(row.handle)]).map((row) => {
  const profile = profiles[lower(row.handle)];
  return { ...row, id: profile.id, name: profile.name, bio: profile.description || '', avatar: profile.profile_image_url || null, tweets: [] };
});
const resolved = new Set(feedPeople.map((p) => p.handle));
for (const name of Object.keys(tabs)) tabs[name] = tabs[name].filter((h) => resolved.has(h));
await attachTweets(feedPeople, repliedTo, myLikes.tweetIds);

await save({
  generatedAt: new Date(NOW).toISOString(),
  tweetsAt: new Date(NOW).toISOString(),
  handle: config.handle,
  windowDays: config.windowDays,
  weekDays: config.weekDays,
  freshHours: config.freshHours,
  minFollowers: config.minFollowers,
  bigAccountFollowers: config.bigAccountFollowers,
  signals: { replies: true, quotes: true, reposts: true, likes: HAS_OAUTH, myLikes: HAS_OAUTH },
  stats: { peopleInWindow: ranked.length, interactionsInWindow: ranked.reduce((s, r) => s + r.inbound.total, 0) },
  tabs,
  counts,
  people: feedPeople,
});
console.error(`Circle: ${rows.filter((r) => r.status).length} relationships, ${feedPeople.length} shown, written to ${OUTPUT}` + (errors.length ? `, ${errors.length} warnings` : ''));
