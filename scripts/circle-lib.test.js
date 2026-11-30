import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateInbound, scorePerson, rankCircle, tallyOutbound, pickTweets, oauth1Header } from './circle-lib.js';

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

test('pickTweets returns newest first, capped, with the replied flag', () => {
  const picked = pickTweets([
    { id: '1', createdAt: daysAgo(5) },
    { id: '2', createdAt: daysAgo(1) },
    { id: '3', createdAt: daysAgo(3) },
  ], { limit: 2, repliedTo: new Set(['3']) });
  assert.deepEqual(picked.map((t) => t.id), ['2', '3']);
  assert.deepEqual(picked.map((t) => t.alreadyReplied), [false, true]);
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
