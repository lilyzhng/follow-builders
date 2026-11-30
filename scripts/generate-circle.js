#!/usr/bin/env node

// ============================================================================
// Follow Builders — Weekly Circle
// ============================================================================
// Ranks who interacted with one account over the last few weeks (replies and
// mentions, quotes, reposts, and likes when user-level keys are set), marks
// mutuals and who is owed a reply, then pulls this week's tweets from the top
// people so there is something concrete to reply to. Writes feed-circle.json.
//
// Usage: node generate-circle.js [--output ../feed-circle.json]
// Env:   X_BEARER_TOKEN (required)
//        TWITTER_API_KEY, TWITTER_API_SECRET, TWITTER_ACCESS_TOKEN,
//        TWITTER_ACCESS_SECRET (optional, all four needed to read likes)
//
// Replies and mentions come from the twitter_reachbacks table that the daily
// twitter-eval snapshot already fills, so they cost no extra X API reads.
// ============================================================================

import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { aggregateInbound, rankCircle, tallyOutbound, pickTweets, oauth1Header } from './circle-lib.js';

const X_API_BASE = 'https://api.x.com/2';
const DAY_MS = 86400 * 1000;
const STALE_REACHBACK_DAYS = 3;
const TAIL_SIZE = 60;
const MAX_RATE_WAIT_MS = 16 * 60 * 1000;
const SCRIPT_DIR = decodeURIComponent(new URL('.', import.meta.url).pathname);

const args = process.argv.slice(2);
const argValue = (flag, fallback) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : fallback; };
const OUTPUT = argValue('--output', join(SCRIPT_DIR, '..', 'feed-circle.json'));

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

// -- X API -------------------------------------------------------------------

// On a rate limit, wait for the window X reports and try once more. The weekly
// job has no deadline, and a skipped call would silently undercount people.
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

// -- Steps -------------------------------------------------------------------

async function fetchOwnTweets(me) {
  const pages = await xPages(
    `/users/${me.id}/tweets?max_results=100&start_time=${windowStart}` +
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

async function fetchReplyEvents() {
  const rows = await sbAll(
    `twitter_reachbacks?select=tweet_id,author_handle,text,created_at&created_at=gte.${windowStart}&order=created_at.desc`,
  );
  const newest = rows[0] ? Date.parse(rows[0].created_at) : 0;
  if (NOW - newest > STALE_REACHBACK_DAYS * DAY_MS) {
    errors.push(`Replies look stale: newest stored mention is ${rows[0]?.created_at || 'missing'}. Check the daily twitter-eval snapshot.`);
  }
  return rows.map((r) => ({
    id: r.tweet_id,
    handle: r.author_handle,
    kind: 'reply',
    at: r.created_at,
    text: r.text,
    url: `https://x.com/${r.author_handle}/status/${r.tweet_id}`,
  }));
}

// Reposts, quotes and likes on the account's own most-engaged posts.
async function fetchEngagementEvents(me, ownTweets, seenIds) {
  const events = [];
  const originals = ownTweets.filter((t) => t.kind === 'post' || t.kind === 'quote');
  const top = (field) => originals.filter((t) => t[field] > 0).sort((a, b) => b[field] - a[field]).slice(0, config.engagementTweetCap);
  const guarded = async (label, tweet, fn) => {
    try { await fn(); } catch (e) { errors.push(`${label} for tweet ${tweet.id}: ${e.message}`); }
  };

  for (const t of top('reposts')) {
    await guarded('reposts', t, async () => {
      const pages = await xPages(`/tweets/${t.id}/retweeted_by?max_results=100&user.fields=username`, { maxPages: 3 });
      for (const u of pages.flatMap((p) => p.data || [])) events.push({ handle: u.username, kind: 'repost', at: t.createdAt });
    });
  }

  for (const t of top('quotes')) {
    await guarded('quotes', t, async () => {
      const pages = await xPages(
        `/tweets/${t.id}/quote_tweets?max_results=100&tweet.fields=created_at,referenced_tweets&expansions=author_id&user.fields=username`,
        { maxPages: 2 },
      );
      for (const page of pages) {
        const users = Object.fromEntries((page.includes?.users || []).map((u) => [u.id, u.username]));
        for (const q of page.data || []) {
          const handle = users[q.author_id];
          // The endpoint also returns plain reposts of a quote; those are already counted as reposts.
          const isRepost = (q.referenced_tweets || []).some((r) => r.type === 'retweeted');
          if (!handle || isRepost || seenIds.has(q.id)) continue;
          events.push({ handle, kind: 'quote', at: q.created_at, text: q.text, url: `https://x.com/${handle}/status/${q.id}` });
        }
      }
    });
  }

  if (HAS_OAUTH) {
    for (const t of top('likes')) {
      await guarded('likes', t, async () => {
        const pages = await xPages(`/tweets/${t.id}/liking_users?max_results=100&user.fields=username`, { maxPages: 3, userContext: true });
        for (const u of pages.flatMap((p) => p.data || [])) events.push({ handle: u.username, kind: 'like', at: t.createdAt });
      });
    }
  }
  return events.filter((e) => lower(e.handle) !== lower(me.username));
}

async function fetchFollowerSet() {
  const rows = await sbAll('twitter_followers?select=handle,last_seen&order=handle');
  const newest = rows.map((r) => r.last_seen).filter(Boolean).sort().pop();
  if (!newest) { errors.push('No stored followers: cannot mark who follows the account.'); return new Set(); }
  // Keep anyone seen in the two days before the latest snapshot, so one partial snapshot does not drop real followers.
  const floor = new Date(Date.parse(newest) - 2 * DAY_MS).toISOString().slice(0, 10);
  return new Set(rows.filter((r) => r.last_seen >= floor).map((r) => lower(r.handle)));
}

async function fetchFollowingSet(me) {
  const pages = await xPages(`/users/${me.id}/following?max_results=1000&user.fields=username`, { maxPages: 5 });
  return new Set(pages.flatMap((p) => p.data || []).map((u) => lower(u.username)));
}

async function fetchProfiles(handles) {
  const profiles = {};
  for (let i = 0; i < handles.length; i += 100) {
    const data = await xGet(
      `/users/by?usernames=${handles.slice(i, i + 100).join(',')}&user.fields=name,description,profile_image_url,public_metrics`,
    );
    for (const u of data.data || []) profiles[lower(u.username)] = u;
  }
  return profiles;
}

async function fetchWeekTweets(profile, repliedTo) {
  const data = await xGet(
    `/users/${profile.id}/tweets?max_results=10&exclude=replies,retweets&start_time=${weekStart}` +
    `&tweet.fields=created_at,public_metrics,note_tweet`,
  );
  const tweets = (data.data || []).map((t) => ({
    id: t.id,
    text: t.note_tweet?.text || t.text,
    createdAt: t.created_at,
    url: `https://x.com/${profile.username}/status/${t.id}`,
    likes: t.public_metrics?.like_count || 0,
    replies: t.public_metrics?.reply_count || 0,
    views: t.public_metrics?.impression_count || 0,
  }));
  return pickTweets(tweets, { limit: config.tweetsPerPerson, repliedTo });
}

// -- Main --------------------------------------------------------------------

const me = (await xGet(`/users/by/username/${config.handle}?user.fields=public_metrics`)).data;
if (!me) { console.error(`User @${config.handle} not found`); process.exit(1); }

const ownTweets = await fetchOwnTweets(me);
const replyEvents = await fetchReplyEvents();
const engagementEvents = await fetchEngagementEvents(me, ownTweets, new Set(replyEvents.map((e) => e.id)));

const scoring = { now: NOW, weekDays: config.weekDays, weights: config.weights, recentMultiplier: config.recentMultiplier };
const people = aggregateInbound([...replyEvents, ...engagementEvents], { ...scoring, exclude: [...config.exclude, config.handle] });
const { outbound, repliedTo } = tallyOutbound(ownTweets, { now: NOW, weekDays: config.weekDays, self: config.handle });
const ranked = rankCircle(people, outbound, scoring);

const [followers, following, defaults, extras] = await Promise.all([
  fetchFollowerSet(),
  fetchFollowingSet(me),
  readJson('config/default-sources.json'),
  readJson('config/extra-sources.json'),
]);
const digestHandles = new Set([...(defaults.x_accounts || []), ...(extras.x_accounts || [])].map((a) => lower(a.handle)));
const flags = (handle) => {
  const followsYou = followers.has(lower(handle));
  const youFollow = following.has(lower(handle));
  return { followsYou, youFollow, mutual: followsYou && youFollow, inDigest: digestHandles.has(lower(handle)) };
};

const top = ranked.slice(0, config.topN);
const profiles = await fetchProfiles(top.map((r) => r.handle));
const topPeople = [];
for (const row of top) {
  const profile = profiles[lower(row.handle)];
  let tweets = [];
  if (!profile) {
    errors.push(`@${row.handle}: profile not found (suspended, renamed or deleted).`);
  } else {
    try { tweets = await fetchWeekTweets(profile, repliedTo); }
    catch (e) { errors.push(`@${row.handle} tweets: ${e.message}`); }
  }
  topPeople.push({
    ...row,
    ...flags(row.handle),
    name: profile?.name || row.handle,
    bio: profile?.description || '',
    avatar: profile?.profile_image_url || null,
    followers: profile?.public_metrics?.followers_count ?? null,
    tweets,
  });
}

const feed = {
  generatedAt: new Date(NOW).toISOString(),
  handle: config.handle,
  windowDays: config.windowDays,
  weekDays: config.weekDays,
  weights: config.weights,
  signals: { replies: true, quotes: true, reposts: true, likes: HAS_OAUTH },
  stats: {
    peopleInWindow: ranked.length,
    interactionsInWindow: ranked.reduce((s, r) => s + r.inbound.total, 0),
    ownTweetsInWindow: ownTweets.length,
  },
  people: topPeople,
  others: ranked.slice(config.topN, config.topN + TAIL_SIZE).map((r) => ({
    handle: r.handle, score: r.score, inbound: r.inbound, outbound: r.outbound, owed: r.owed, ...flags(r.handle),
  })),
  errors: errors.length ? errors : null,
};

await writeFile(OUTPUT, JSON.stringify(feed, null, 2));
console.error(`Circle: ${ranked.length} people, top ${topPeople.length} written to ${OUTPUT}` + (errors.length ? `, ${errors.length} warnings` : ''));
