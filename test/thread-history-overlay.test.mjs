import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ThreadHistoryOverlay } from '../lib/thread-history-overlay.mjs';

test('question acknowledgement retains client identity and question anchor across restart', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-panel-question-overlay-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateFile = path.join(directory, 'steers.json');
  const overlay = new ThreadHistoryOverlay({ stateFile });
  const position = await overlay.recordSteer({ hostId: 'local', threadId: 'thread-1', turnId: 'turn-1',
    operationId: 'reply:question', clientId: 'panel-question:q1', input: [{ type: 'text', text: '> Which color?\n\nGreen' }] });
  assert.equal(position.item.clientId, 'panel-question:q1');
  assert.deepEqual(position.afterItemIds, ['q1']);
  const restarted = await new ThreadHistoryOverlay({ stateFile }).load();
  const source = history();
  source.data[0].items.splice(1, 0, { id: 'q1', type: 'agentMessage', text: 'Which color?', delivery: 'async',
    questions: [{ title: 'Which color?', options: ['Blue', 'Green'] }] });
  const items = restarted.decorate('local', 'thread-1', source).data[0].items;
  assert.deepEqual(items.map(item => item.id), ['user-1', 'q1', 'panel-steer-reply:question', 'agent-1']);
  assert.equal(items[2].clientId, 'panel-question:q1');
  assert.equal(items[2].optimisticLabel, 'You · answer accepted; waiting for Codex');
});

test('legacy question receipts recover only from an unambiguous question-tool quote, and preserve real duplicate sends', async () => {
  const overlay = new ThreadHistoryOverlay();
  for (const id of ['first', 'second']) await overlay.recordSteer({ hostId: 'local', threadId: 'thread-1', turnId: 'turn-1',
    operationId: `${id}:question`, input: [{ type: 'text', text: '> Which color?\n\nGreen' }] });
  const source = history();
  source.data[0].status = 'inProgress';
  source.data[0].items[1] = { id: 'q1', type: 'agentMessage', text: 'Which color?', delivery: 'async',
    questions: [{ title: 'Which color?', options: ['Blue', 'Green'] }] };
  let items = overlay.decorate('local', 'thread-1', source).data[0].items;
  assert.deepEqual(items.map(item => item.id), ['user-1', 'q1', 'panel-steer-first:question', 'panel-steer-second:question']);
  assert.ok(items.slice(2).every(item => item.clientId === 'panel-question:q1'));
  assert.equal(overlay.steers[0].clientId, undefined, 'legacy recovery is read-only');
  source.data[0].items.push({ ...structuredClone(source.data[0].items[1]), id: 'q2' });
  items = overlay.decorate('local', 'thread-1', source).data[0].items;
  assert.ok(items.filter(item => item.panelSteer).every(item => !item.clientId), 'ambiguous repeat questions are not guessed');
});

function history(threadId = 'thread-1', turnId = 'turn-1') {
  return {
    data: [{
      threadId,
      id: turnId,
      status: 'completed',
      items: [
        { id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'start' }] },
        { id: 'agent-1', type: 'agentMessage', text: 'done' },
      ],
    }],
  };
}

test('persists accepted steers and restores them before the final reply', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-panel-overlay-'));
  const stateFile = path.join(directory, 'steers.json');
  const overlay = await new ThreadHistoryOverlay({ stateFile }).load();
  await overlay.recordSteer({
    hostId: 'local',
    threadId: 'thread-1',
    turnId: 'turn-1',
    operationId: 'send-1',
    input: [{ type: 'text', text: 'change direction' }],
  });

  const restarted = await new ThreadHistoryOverlay({ stateFile }).load();
  const result = restarted.decorate('local', 'thread-1', history());
  assert.deepEqual(result.data[0].items.map((item) => item.id), [
    'user-1',
    'panel-steer-send-1',
    'agent-1',
  ]);
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).steers.length, 1);
});

test('does not discard an image steer just because another steer has the same caption', async () => {
  const overlay = new ThreadHistoryOverlay();
  await overlay.recordSteer({ hostId: 'local', threadId: 'thread-1', turnId: 'turn-1', operationId: 'image-steer',
    input: [{ type: 'text', text: 'look' }, { type: 'image', url: 'data:image/png;base64,new-image' }] });
  const original = history();
  original.data[0].items.splice(1, 0, { id: 'other-steer', type: 'userMessage',
    content: [{ type: 'text', text: 'look' }, { type: 'image', url: 'data:image/png;base64,old-image' }] });
  const result = overlay.decorate('local', 'thread-1', original);
  assert.ok(result.data[0].items.some((item) => item.id === 'panel-steer-image-steer'));
});

test('keeps only the newest activity and restores it into lightweight history', async () => {
  const overlay = new ThreadHistoryOverlay({ maxActivity: 2 });
  for (let index = 1; index <= 3; index += 1) {
    overlay.recordNotification('local', {
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: `tool-${index}`, type: 'commandExecution', command: `echo ${index}`, status: 'completed' },
      },
    });
  }
  const result = overlay.decorate('local', 'thread-1', history());
  assert.deepEqual(result.data[0].items.map((item) => item.id), ['user-1', 'tool-2', 'tool-3', 'agent-1']);
  assert.equal(result.data[0].items[1].panelDetailAvailable, true);
  assert.equal(overlay.readActivity('local', 'thread-1', 'turn-1', 'tool-2').command, 'echo 2');
});

test('samples command output previews and compacts completed activity for browsers', () => {
  const overlay = new ThreadHistoryOverlay();
  overlay.recordNotification('local', {
    method: 'item/started',
    params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'tool-1', type: 'commandExecution' } },
  });
  overlay.recordNotification('local', {
    method: 'item/commandExecution/outputDelta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'tool-1', delta: 'one\ntwo\nthree\nfour' },
  });
  const preview = overlay.compactNotification('local', {
    method: 'item/commandExecution/outputDelta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'tool-1', delta: 'four' },
  });
  assert.equal(preview.method, 'panel/item/activityPreview');
  assert.equal(preview.params.preview, 'two\nthree\nfour');
  assert.equal(overlay.compactNotification('local', {
    method: 'item/commandExecution/outputDelta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'tool-1', delta: 'more' },
  }), null);

  const notification = overlay.compactNotification('local', {
    method: 'item/completed',
    params: {
      threadId: 'thread-1', turnId: 'turn-1',
      item: { id: 'tool-1', type: 'commandExecution', status: 'completed', aggregatedOutput: 'one\ntwo\nthree\nfour' },
    },
  });
  assert.equal(notification.params.item.aggregatedOutput, undefined);
  assert.equal(notification.params.item.panelPreview, 'two\nthree\nfour');

  const completed = overlay.compactNotification('local', {
    method: 'turn/completed',
    params: {
      threadId: 'thread-1',
      turn: {
        id: 'turn-1',
        items: [
          { id: 'user-1', type: 'userMessage', content: [] },
          { id: 'tool-1', type: 'commandExecution', aggregatedOutput: 'large output' },
        ],
      },
    },
  });
  assert.equal(completed.params.turn.items[0].type, 'userMessage');
  assert.equal(completed.params.turn.items[1].aggregatedOutput, undefined);
  assert.equal(completed.params.turn.items[1].panelDetailAvailable, true);
});

test('does not duplicate a steer already present in daemon history', async () => {
  const overlay = new ThreadHistoryOverlay();
  await overlay.recordSteer({
    hostId: 'local', threadId: 'thread-1', turnId: 'turn-1', operationId: 'send-1',
    input: [{ type: 'text', text: 'change direction' }],
  });
  const source = history();
  source.data[0].items.splice(1, 0, {
    id: 'daemon-steer', type: 'userMessage', content: [{ type: 'text', text: 'change direction' }],
  });
  const result = overlay.decorate('local', 'thread-1', source);
  assert.equal(result.data[0].items.filter((item) => item.type === 'userMessage').length, 2);
});

test('restores activity and steers around intermediate replies instead of gathering them before the final', async () => {
  const overlay = new ThreadHistoryOverlay();
  const base = { threadId: 'thread-1', turnId: 'turn-1' };
  const emit = (item) => overlay.recordNotification('local', { method: 'item/completed', params: { ...base, item } });
  const user = history().data[0].items[0];
  const commentary = { id: 'commentary', type: 'agentMessage', text: 'before steer' };
  const response = { id: 'response', type: 'agentMessage', text: 'after steer' };
  emit(user);
  emit({ id: 'tool-before', type: 'commandExecution' });
  emit(commentary);
  await overlay.recordSteer({ hostId: 'local', ...base, operationId: 'send-1', input: [{ type: 'text', text: 'steer' }] });
  emit({ id: 'tool-after', type: 'commandExecution' });
  emit(response);
  const source = history();
  source.data[0].items.splice(1, 0, commentary, response);
  const result = overlay.decorate('local', 'thread-1', source);
  assert.deepEqual(result.data[0].items.map((item) => item.id), ['user-1', 'tool-before', 'commentary', 'panel-steer-send-1', 'tool-after', 'response', 'agent-1']);
  // When the daemon supplies the actual steer, activity must follow that ID.
  source.data[0].items.splice(2, 0, { id: 'native-steer', type: 'userMessage', content: [{ type: 'text', text: 'steer' }] });
  assert.deepEqual(overlay.decorate('local', 'thread-1', source).data[0].items.map((item) => item.id),
    ['user-1', 'tool-before', 'commentary', 'native-steer', 'tool-after', 'response', 'agent-1']);
});

test('identical steers are matched one-to-one, not silently dropped', async () => {
  const overlay = new ThreadHistoryOverlay();
  const input = [{ type: 'text', text: 'repeat' }];
  for (const operationId of ['one', 'two']) await overlay.recordSteer({ hostId: 'local', threadId: 'thread-1', turnId: 'turn-1', operationId, input });
  const source = history();
  source.data[0].items.splice(1, 0, { id: 'native', type: 'userMessage', content: input });
  assert.equal(overlay.decorate('local', 'thread-1', source).data[0].items.filter((item) => item.type === 'userMessage').length, 3);
});

test('real history IDs anchor tools on both sides of the latest response', () => {
  const overlay = new ThreadHistoryOverlay();
  const emit = (item) => overlay.recordNotification('local', { method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item } });
  const response = { id: 'msg_response', type: 'agentMessage', text: 'working', phase: 'commentary' };
  emit({ id: 'before', type: 'commandExecution' });
  emit(response);
  emit({ id: 'after', type: 'commandExecution' });
  const source = history();
  source.data[0].itemsView = 'summary';
  source.data[0].items[1] = { ...response, id: 'item-2' };
  assert.deepEqual(overlay.decorate('local', 'thread-1', source).data[0].items.map((item) => item.id),
    ['user-1', 'before', 'item-2', 'after']);
});

test('refresh uses the native steer consumption position, not the earlier acknowledgement', async () => {
  const overlay = new ThreadHistoryOverlay();
  const base = { threadId: 'thread-1', turnId: 'turn-1' };
  const emit = (item) => overlay.recordNotification('local', { method: 'item/completed', params: { ...base, item } });
  const input = [{ type: 'text', text: 'steer' }];
  await overlay.recordSteer({ hostId: 'local', ...base, input, operationId: 'send' });
  emit({ id: 'before-native', type: 'commandExecution' });
  emit({ id: 'native-steer', type: 'userMessage', content: input });
  emit({ id: 'after-native', type: 'commandExecution' });
  const response = { id: 'msg_response', type: 'agentMessage', text: 'working', phase: 'commentary' };
  emit(response);
  const source = history();
  source.data[0].itemsView = 'summary';
  source.data[0].items[1] = { ...response, id: 'item-4' };
  assert.deepEqual(overlay.decorate('local', 'thread-1', source).data[0].items.map((item) => item.id),
    ['user-1', 'before-native', 'native-steer', 'after-native', 'item-4']);
});

test('a duplicate user notification cannot consume a second identical steer', async () => {
  const overlay = new ThreadHistoryOverlay();
  const base = { threadId: 'thread-1', turnId: 'turn-1' };
  const input = [{ type: 'text', text: 'same input' }];
  for (const operationId of ['one', 'two']) await overlay.recordSteer({ hostId: 'local', ...base, input, operationId });
  const notification = { method: 'item/completed', params: { ...base, item: { id: 'native-one', type: 'userMessage', content: input } } };
  overlay.recordNotification('local', notification);
  overlay.recordNotification('local', notification);
  assert.equal(overlay.steers[0].nativeItemId, 'native-one');
  assert.equal(overlay.steers[1].nativeItemId, undefined);
});

test('native-before-ack matching excludes pre-existing identical user messages', async () => {
  const overlay = new ThreadHistoryOverlay();
  const base = { threadId: 'thread-1', turnId: 'turn-1' };
  const input = [{ type: 'text', text: 'same input' }];
  for (const id of ['original-user', 'native-steer']) overlay.recordNotification('local', {
    method: 'item/completed', params: { ...base, item: { id, type: 'userMessage', content: input } },
  });
  await overlay.recordSteer({ hostId: 'local', ...base, input, operationId: 'one', knownItemIds: ['original-user'] });
  assert.equal(overlay.steers[0].nativeItemId, 'native-steer');
});

test('new activity after Panel startup follows an unobserved in-progress commentary', () => {
  const overlay = new ThreadHistoryOverlay();
  overlay.recordNotification('local', { method: 'item/completed', params: {
    threadId: 'thread-1', turnId: 'turn-1', item: { id: 'new-tool', type: 'commandExecution' },
  } });
  const source = history();
  source.data[0].status = 'inProgress';
  assert.deepEqual(overlay.decorate('local', 'thread-1', source).data[0].items.map((item) => item.id),
    ['user-1', 'agent-1', 'new-tool']);
});

test('overlapping receipt and native-position writes persist the latest steer', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-panel-native-steer-'));
  const stateFile = path.join(directory, 'steers.json');
  const overlay = new ThreadHistoryOverlay({ stateFile });
  const base = { threadId: 'thread-1', turnId: 'turn-1' };
  const input = [{ type: 'text', text: 'steer' }];
  const receipt = overlay.recordSteer({ hostId: 'local', ...base, input, operationId: 'saved' });
  overlay.recordNotification('local', { method: 'item/completed', params: { ...base,
    item: { id: 'native', type: 'userMessage', content: input },
  } });
  await receipt;
  await overlay.persistence;
  const restarted = await new ThreadHistoryOverlay({ stateFile }).load();
  assert.equal(restarted.steers[0].nativeItemId, 'native');
});

test('a saved steer retains its message anchor after a Panel restart', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-panel-anchor-'));
  const stateFile = path.join(directory, 'steers.json');
  const overlay = new ThreadHistoryOverlay({ stateFile });
  const before = { id: 'before', type: 'agentMessage', text: 'before' };
  const after = { id: 'after', type: 'agentMessage', text: 'after' };
  overlay.recordNotification('local', { method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: before } });
  const position = await overlay.recordSteer({ hostId: 'local', threadId: 'thread-1', turnId: 'turn-1', operationId: 'saved', input: [] });
  assert.deepEqual(position, { id: 'panel-steer-saved', afterItemIds: ['before'] });
  const restarted = await new ThreadHistoryOverlay({ stateFile }).load();
  const source = history();
  source.data[0].items.splice(1, 0, before, after);
  assert.deepEqual(restarted.decorate('local', 'thread-1', source).data[0].items.map((item) => item.id),
    ['user-1', 'before', 'panel-steer-saved', 'after', 'agent-1']);
});
