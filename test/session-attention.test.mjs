import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionAttention, sessionIndicators } from '../public/session-attention.js';

function storage() {
  let value = null;
  return { getItem: () => value, setItem: (_, next) => { value = next; } };
}
const completed = (id = 'turn', status = 'completed') => ({ threadId: 'thread', turn: { id, status } });

test('attention follows only opened sessions, is tab/host scoped and survives reload', () => {
  const saved = storage(), one = new SessionAttention(saved), other = new SessionAttention(storage());
  assert.equal(one.event('host', 'turn/completed', completed()), false);
  one.follow('host', 'thread');
  other.follow('host', 'thread');
  assert.equal(one.event('other-host', 'turn/completed', completed()), false);
  one.event('host', 'turn/completed', completed());
  assert.equal(one.get('host', 'thread').unread, 'done');
  assert.equal(other.get('host', 'thread').unread, null);
  const reloaded = new SessionAttention(saved);
  assert.equal(reloaded.get('host', 'thread').unread, 'done');
  reloaded.read('host', 'thread');
  assert.equal(reloaded.event('host', 'turn/completed', completed()), false, 'replay does not make a read turn unread again');
  assert.equal(reloaded.get('host', 'thread').unread, null);
});

test('only actual reply/terminal events create attention, never idle/disconnect/rename', () => {
  const tracker = new SessionAttention(storage());
  tracker.follow('host', 'thread');
  for (const method of ['thread/status/changed', 'thread/name/updated', 'thread/closed', 'turn/started']) {
    assert.equal(tracker.event('host', method, completed()), false);
  }
  tracker.event('host', 'item/completed', { threadId: 'thread', turnId: 'turn', item: { id: 'reply', type: 'agentMessage', text: 'Reply' } });
  assert.equal(tracker.get('host', 'thread').unread, 'reply');
  tracker.event('host', 'turn/completed', completed('failed', 'failed'));
  assert.equal(tracker.get('host', 'thread').unread, 'failed');
  tracker.event('host', 'turn/completed', completed('interrupted', 'interrupted'));
  assert.equal(tracker.get('host', 'thread').unread, 'stopped');
  assert.deepEqual(sessionIndicators({ type: 'active' }, null, false), { activity: 'Unknown', attention: null });
  assert.deepEqual(sessionIndicators({ type: 'active', activeFlags: ['waitingOnUserInput'] }, 'reply', true), { activity: 'Waiting', attention: 'New reply' });
  assert.equal(sessionIndicators({ type: 'active', activeFlags: ['waitingOnApproval'] }, null, true).activity, 'Waiting');
  assert.equal(sessionIndicators({ type: 'active' }, null, true).activity, 'Working');
});

test('tracking stays bounded and tolerates unavailable storage', () => {
  const tracker = new SessionAttention({ getItem() { throw Error(); }, setItem() { throw Error(); } }, 2);
  tracker.follow('host', 'old'); tracker.follow('host', 'thread'); tracker.follow('host', 'new');
  assert.equal(tracker.get('host', 'old'), undefined);
  tracker.event('host', 'turn/completed', completed());
  assert.equal(tracker.get('host', 'thread').unread, 'done');
});
