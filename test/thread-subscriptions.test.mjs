import assert from 'node:assert/strict';
import test from 'node:test';
import { ThreadSubscriptions } from '../lib/thread-subscriptions.mjs';

test('expires an unviewed idle subscription but keeps viewed and active ones', async () => {
  let now = 1000;
  const removed = [];
  const subscriptions = new ThreadSubscriptions({
    idleMs: 100,
    now: () => now,
    unsubscribe: async (hostId, threadId) => removed.push(`${hostId}:${threadId}`),
  });
  const viewer = {};
  subscriptions.touch('local', 'idle');
  subscriptions.touch('local', 'viewed');
  subscriptions.touch('local', 'active', { active: true });
  subscriptions.view(viewer, 'local', 'viewed');
  now = 1200;
  await subscriptions.prune();
  assert.deepEqual(removed, ['local:idle']);
  assert.deepEqual([...subscriptions.hostSubscriptions('local').keys()], ['viewed', 'active']);
});

test('evicts the least recently used idle subscription at the host limit', async () => {
  let now = 1;
  const removed = [];
  const subscriptions = new ThreadSubscriptions({
    maxPerHost: 2,
    now: () => now,
    unsubscribe: async (_hostId, threadId) => removed.push(threadId),
  });
  subscriptions.touch('local', 'old');
  now = 2;
  subscriptions.touch('local', 'new');
  await subscriptions.reserve('local', 'third');
  assert.deepEqual(removed, ['old']);
  assert.deepEqual([...subscriptions.hostSubscriptions('local').keys()], ['new', 'third']);
});

test('does not evict viewed or active subscriptions', async () => {
  const subscriptions = new ThreadSubscriptions({ maxPerHost: 2, unsubscribe: async () => {} });
  subscriptions.touch('local', 'active', { active: true });
  subscriptions.touch('local', 'viewed');
  subscriptions.view({}, 'local', 'viewed');
  await assert.rejects(() => subscriptions.reserve('local', 'third'), { code: 'SUBSCRIPTION_LIMIT' });
});

test('keeps the total cap during concurrent reservations', async () => {
  const subscriptions = new ThreadSubscriptions({ maxPerHost: 1, unsubscribe: async () => {} });
  await Promise.all([
    subscriptions.reserve('local', 'first'),
    subscriptions.reserve('local', 'second'),
  ]);
  assert.equal(subscriptions.hostSubscriptions('local').size, 1);
});
