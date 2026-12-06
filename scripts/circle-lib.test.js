import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateInbound, scorePerson, rankCircle, tallyOutbound, pickTweets, classify, nextMove, buildTabs, oauth1Header, snapshotStaleError, isDriveBy } from './circle-lib.js';

const NOW = Date.parse('2026-11-30T00:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 86400 * 1000).toISOString();
const OPTS = { now: NOW, weekDays: 7, weights: { reply: 3, quote: 4, repost: 3, like: 1 }, recentMultiplier: 2 };

test('aggregateInbound counts per kind, week window and latest worded interaction', () => {
  const people = aggregateInbound([
    { handle: 'Ann', kind: 'reply', at: daysAgo(2), text: 'new', url: 'u2' },
    { handle: 'ann', kind: 'reply', at: daysAgo(20), text: 'old', url: 'u1' },
    { handle: 'ann', kind: 'like', at: daysAgo(1) },
    { handle: 'bob', kind: 'repost', at: daysAgo(10) },
  ], OPTS);
  const ann = people.get('ann');
  assert.deepEqual(ann.inbound, { reply: 2, quote: 0, repost: 0, like: 1, total: 3, week: 2 });
  assert.equal(ann.lastInteraction.text, 'new');
  assert.equal(people.get('bob').inbound.week, 0);
  assert.equal(people.get('bob').lastInteraction, null);
});

test('aggregateInbound drops excluded handles, unknown kinds and empty handles', () => {
  const people = aggregateInbound([
    { handle: 'SotaTV_', kind: 'repost', at: daysAgo(1) },
    { handle: 'ann', kind: 'bookmark', at: daysAgo(1) },
    { handle: '', kind: 'reply', at: daysAgo(1) },
  ], { ...OPTS, exclude: ['sotatv_'] });
  assert.equal(people.size, 0);
});

test('aggregateInbound handles empty input and a missing timestamp', () => {
  assert.equal(aggregateInbound([], OPTS).size, 0);
  const p = aggregateInbound([{ handle: 'ann', kind: 'like', at: null }], OPTS).get('ann');
  assert.equal(p.inbound.like, 1);
  assert.equal(p.inbound.week, 0);
});

test('scorePerson doubles interactions from the last week', () => {
  const people = aggregateInbound([
    { handle: 'ann', kind: 'reply', at: daysAgo(2) },
    { handle: 'ann', kind: 'reply', at: daysAgo(20) },
    { handle: 'ann', kind: 'like', at: daysAgo(20) },
  ], OPTS);
  assert.equal(scorePerson(people.get('ann'), OPTS), 3 * 2 + 3 + 1);
});

test('rankCircle sorts by score and computes owed from replies and quotes minus outbound', () => {
  const people = aggregateInbound([
    { handle: 'ann', kind: 'reply', at: daysAgo(2) },
    { handle: 'ann', kind: 'quote', at: daysAgo(3) },
    { handle: 'ann', kind: 'like', at: daysAgo(3) },
    { handle: 'bob', kind: 'like', at: daysAgo(3) },
  ], OPTS);
  const rows = rankCircle(people, { ann: { total: 1, week: 1 } }, OPTS);
  assert.deepEqual(rows.map((r) => r.handle), ['ann', 'bob']);
  assert.equal(rows[0].owed, 1);
  assert.deepEqual(rows[1].outbound, { total: 0, week: 0 });
  assert.equal(rows[1].owed, 0);
});

test('tallyOutbound counts replies, quotes and reposts to others and records replied tweet ids', () => {
  const { outbound, repliedTo } = tallyOutbound([
    { kind: 'reply', createdAt: daysAgo(1), targetHandle: 'Ann', targetTweetId: '11' },
    { kind: 'reply', createdAt: daysAgo(15), targetHandle: 'ann', targetTweetId: '12' },
    { kind: 'retweet', createdAt: daysAgo(1), targetHandle: 'bob', targetTweetId: '13' },
    { kind: 'reply', createdAt: daysAgo(1), targetHandle: 'me', targetTweetId: '14' },
    { kind: 'post', createdAt: daysAgo(1), targetHandle: null, targetTweetId: null },
  ], { now: NOW, weekDays: 7, self: 'Me' });
  assert.deepEqual(outbound, { ann: { total: 2, week: 1 }, bob: { total: 1, week: 1 } });
  assert.deepEqual([...repliedTo].sort(), ['11', '12', '14']);
});

const rel = (reply, out, extra = {}) => ({
  inbound: { reply, quote: 0, repost: 0, like: extra.like || 0 }, outbound: { total: out },
  myLikes: extra.myLikes || 0, mutual: !!extra.mutual, history: extra.history || 0,
});

test('classify sorts a relationship into well, owe, reaching, quiet or none', () => {
  assert.equal(classify(rel(2, 2)), 'well');
  assert.equal(classify(rel(3, 1)), 'owe');
  assert.equal(classify(rel(1, 0)), 'owe');
  assert.equal(classify(rel(1, 1)), 'reaching');
  assert.equal(classify(rel(0, 4)), 'reaching');
  assert.equal(classify(rel(0, 0, { mutual: true })), 'quiet');
  assert.equal(classify(rel(0, 0, { history: 3 })), 'quiet');
  assert.equal(classify(rel(0, 0)), null);
});

test('classify counts likes as touches in both directions', () => {
  assert.equal(classify(rel(0, 0, { like: 1 })), 'owe');
  assert.equal(classify(rel(0, 0, { like: 1, myLikes: 1 })), 'reaching');
  assert.equal(classify(rel(1, 0, { myLikes: 1 })), 'reaching');
  assert.equal(classify(rel(1, 0, { like: 2, myLikes: 3 })), 'well');
  assert.equal(classify(rel(0, 0, { myLikes: 2 })), 'reaching');
});

test('nextMove asks for words only when their words outnumber the words sent back', () => {
  assert.equal(nextMove(rel(2, 1)), 'reply');
  assert.equal(nextMove(rel(1, 1, { like: 3 })), 'like');
  assert.equal(nextMove(rel(0, 0, { like: 1 })), 'like');
});

test('buildTabs caps each tab, applies the follower floor and orders each tab by its own rule', () => {
  const row = (handle, status, followers, o = {}) => ({
    handle, status, followers, score: o.score || 0, history: o.history || 0, mutual: !!o.mutual, followsYou: true,
    inbound: { reply: o.reply || 0, quote: 0, repost: 0, like: o.like || 0 }, outbound: { total: o.out || 0 }, myLikes: 0,
  });
  const rows = [
    row('tinyOwe', 'owe', 50, { reply: 1 }), row('midOwe', 'owe', 5000, { reply: 1 }),
    row('bigOwe', 'owe', 90000, { reply: 1, history: 1 }), row('hugeLiker', 'owe', 900000, { like: 1 }),
    row('bigWell', 'well', 200000, { score: 9, reply: 3, out: 3, history: 12 }),
    row('tinyWell', 'well', 80, { score: 30, reply: 4, out: 4 }),
    row('oldFriend', 'quiet', 40000, { history: 5 }), row('silentMutual', 'quiet', 70000, { mutual: true }),
    row('celebrity', 'reaching', 5000000, { out: 1 }), row('invested', 'reaching', 20000, { out: 6, history: 2 }),
    row('stranger', null, 500000),
  ];
  const { tabs, counts } = buildTabs(rows, { listSize: 2, minFollowers: 1000, bigAccountFollowers: 10000 });
  assert.deepEqual(tabs.owe, ['bigOwe', 'midOwe']);
  assert.deepEqual(tabs.well, ['tinyWell', 'bigWell']);
  assert.deepEqual(tabs.reaching, ['invested', 'celebrity']);
  assert.deepEqual(tabs.quiet, ['oldFriend', 'silentMutual']);
  assert.deepEqual(tabs.big, ['bigWell', 'oldFriend']);
  assert.ok(buildTabs(rows, { listSize: 10, minFollowers: 1000, bigAccountFollowers: 10000 }).tabs.big.includes('hugeLiker'));
  assert.deepEqual(counts, { big: 6, owe: 3, reaching: 2, quiet: 2, well: 2 });
  assert.deepEqual(buildTabs([], { listSize: 10, minFollowers: 1000, bigAccountFollowers: 10000 }).counts,
    { big: 0, owe: 0, reaching: 0, quiet: 0, well: 0 });
});

test('pickTweets returns newest first, capped, with the replied flag', () => {
  const picked = pickTweets([
    { id: '1', createdAt: daysAgo(5) },
    { id: '2', createdAt: daysAgo(1) },
    { id: '3', createdAt: daysAgo(3) },
  ], { limit: 2, repliedTo: new Set(['3']), liked: new Set(['2']) });
  assert.deepEqual(picked.map((t) => t.id), ['2', '3']);
  assert.deepEqual(picked.map((t) => t.alreadyReplied), [false, true]);
  assert.deepEqual(picked.map((t) => t.alreadyLiked), [true, false]);
  assert.deepEqual(pickTweets([], { limit: 3 }), []);
});

test('oauth1Header is deterministic for a fixed nonce and signs the query string', () => {
  const creds = { apiKey: 'ck', apiSecret: 'cs', accessToken: 'at', accessSecret: 'as' };
  const fixed = { nonce: 'abc', timestamp: 1700000000 };
  const a = oauth1Header('https://api.x.com/2/tweets/1/liking_users?max_results=100', creds, fixed);
  const b = oauth1Header('https://api.x.com/2/tweets/1/liking_users?max_results=100', creds, fixed);
  const c = oauth1Header('https://api.x.com/2/tweets/1/liking_users?max_results=50', creds, fixed);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^OAuth oauth_consumer_key="ck", oauth_nonce="abc", oauth_signature_method="HMAC-SHA1", oauth_timestamp="1700000000", oauth_token="at", oauth_version="1.0", oauth_signature="[^"]+"$/);
});

test('snapshotStaleError: fresh snapshot is fine even with no recent mentions', () => {
  assert.equal(snapshotStaleError(daysAgo(1), NOW), null);
  assert.equal(snapshotStaleError(daysAgo(2), NOW), null);
});

test('snapshotStaleError: old, missing or unparseable snapshot warns', () => {
  assert.match(snapshotStaleError(daysAgo(3), NOW), /last ran 2026-11-27/);
  assert.match(snapshotStaleError(undefined, NOW), /last ran never/);
  assert.match(snapshotStaleError('garbage', NOW), /last ran garbage/);
});

const row = (o) => ({
  handle: 'x', status: 'owe', followers: 200000, score: 3, history: 0, followsYou: false, youFollow: false, mutual: false,
  inbound: { reply: 0, quote: 1, repost: 0, like: 0, total: 1 }, outbound: { total: 0 }, myLikes: 0, ...o,
});

test('isDriveBy: a stranger with one touch is a drive-by', () => {
  assert.equal(isDriveBy(row({})), true);
  assert.equal(isDriveBy(row({ history: 1, inbound: { reply: 1, quote: 0, repost: 0, like: 0, total: 1 } })), true);
});

test('isDriveBy: any follow, earlier history, a second touch or my touch makes it real', () => {
  assert.equal(isDriveBy(row({ followsYou: true })), false);
  assert.equal(isDriveBy(row({ youFollow: true })), false);
  assert.equal(isDriveBy(row({ history: 2 })), false);
  assert.equal(isDriveBy(row({ inbound: { reply: 1, quote: 1, repost: 0, like: 0, total: 2 } })), false);
  assert.equal(isDriveBy(row({ myLikes: 1 })), false);
});

test('buildTabs keeps drive-bys off Your turn and Big accounts', () => {
  const opts = { listSize: 10, minFollowers: 1000, bigAccountFollowers: 10000 };
  const { tabs, counts } = buildTabs([
    row({ handle: 'hater' }),
    row({ handle: 'friend', followsYou: true }),
  ], opts);
  assert.deepEqual(tabs.owe, ['friend']);
  assert.deepEqual(tabs.big, ['friend']);
  assert.equal(counts.owe, 1);
});
