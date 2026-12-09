import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activityLabel,
  activityPreview,
  filterThreads,
  isActivityItem,
  mergeRecentTurns,
  mergeTurn,
  normalizeWorkspace,
  panelRouteHref,
  parsePanelRoute,
  optimisticUserMessageLabel,
  parseSlashInput,
  searchThreads,
  storagePart,
  submissionWasDelivered,
  threadIsWorking,
  ThreadStateCache,
  workspaceChoices,
} from '../public/ui-helpers.js';

const threads = [
  { id: '1', cwd: '/work/one', preview: 'Alpha' },
  { id: '2', cwd: '/work/two', preview: 'Beta' },
  { id: '3', cwd: '/work/one/', preview: 'Gamma' },
];

test('normalizes only trailing path separators', () => {
  assert.equal(normalizeWorkspace(' /work/one/ '), '/work/one');
  assert.equal(normalizeWorkspace('/'), '/');
});

test('parses and builds tab-local panel routes', () => {
  assert.deepEqual(parsePanelRoute('?host=BUILD-HOST&workspace=%2Fwork%2Fone%2F&thread=thread-1'), {
    explicit: true,
    hostId: 'BUILD-HOST',
    workspace: '/work/one',
    threadId: 'thread-1',
  });
  assert.deepEqual(parsePanelRoute(''), {
    explicit: false,
    hostId: null,
    workspace: null,
    threadId: null,
  });
  assert.equal(panelRouteHref({
    hostId: 'BUILD-HOST',
    workspace: '/work/one',
    threadId: 'thread-1',
  }), '/?host=BUILD-HOST&workspace=%2Fwork%2Fone&thread=thread-1');
});

test('keeps thread results inside the selected workspace', () => {
  assert.deepEqual(filterThreads(threads, '').map((thread) => thread.id), ['1', '2', '3']);
  assert.deepEqual(filterThreads(threads, '', 'beta').map((thread) => thread.id), ['2']);
  assert.deepEqual(filterThreads(threads, '/work/one').map((thread) => thread.id), ['1', '3']);
  assert.deepEqual(filterThreads(threads, '/work/one', 'gamma').map((thread) => thread.id), ['3']);
});

test('keeps an explicit all-workspaces route distinct from an unspecified workspace', () => {
  const href = panelRouteHref({ hostId: 'local', workspace: '', threadId: 'thread-1' });
  assert.equal(href, '/?host=local&workspace=&thread=thread-1');
  assert.equal(parsePanelRoute(href.slice(href.indexOf('?'))).workspace, '');
  assert.equal(parsePanelRoute('?host=local').workspace, null);
});

test('searches the global thread list by title or workspace', () => {
  assert.deepEqual(searchThreads(threads, 'beta').map((thread) => thread.id), ['2']);
  assert.deepEqual(searchThreads(threads, '/work/one').map((thread) => thread.id), ['1', '3']);
  assert.deepEqual(searchThreads(threads).map((thread) => thread.id), ['1', '2', '3']);
});

test('makes storage values safe without losing path identity', () => {
  assert.equal(storagePart('/work/one'), '%2Fwork%2Fone');
  assert.notEqual(storagePart('/work/one'), storagePart('/work/two'));
});

test('keeps recent thread state per host without an unbounded cache', () => {
  const cache = new ThreadStateCache(2);
  cache.set('local', { id: 'same', turns: [{ id: 'local-tool' }] });
  cache.set('remote', { id: 'same', turns: [{ id: 'remote-tool' }] });
  assert.equal(cache.get('local', 'same').turns[0].id, 'local-tool');
  assert.equal(cache.get('remote', 'same').turns[0].id, 'remote-tool');

  cache.set('remote', { id: 'new', turns: [] });
  assert.equal(cache.get('local', 'same'), null);
});

test('workspace choices include custom, default, and discovered paths once', () => {
  assert.deepEqual(workspaceChoices(threads, '/work/one', '/work/new'), [
    '/work/new',
    '/work/one',
    '/work/two',
  ]);
});

test('parses command and argument filtering for the slash popup', () => {
  assert.deepEqual(parseSlashInput('/mo'), {
    commandQuery: 'mo',
    hasArgument: false,
    argumentQuery: '',
  });
  assert.deepEqual(parseSlashInput('/model gpt-5'), {
    commandQuery: 'model',
    hasArgument: true,
    argumentQuery: 'gpt-5',
  });
  assert.equal(parseSlashInput('hello /model'), null);
  assert.equal(parseSlashInput('/model\nhello'), null);
});

test('merges a sparse turn reply without dropping streamed items', () => {
  const current = {
    id: 'turn-1',
    status: 'inProgress',
    items: [{ id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'hello' }] }],
  };
  assert.deepEqual(mergeTurn(current, { id: 'turn-1', status: 'inProgress', items: [] }), current);
  assert.deepEqual(
    mergeTurn(current, { id: 'turn-1', status: 'completed', items: [{ id: 'agent-1', type: 'agentMessage', text: 'done' }] }),
    { ...current, status: 'completed', items: [...current.items, { id: 'agent-1', type: 'agentMessage', text: 'done' }] },
  );
});

test('puts a newest-first history page in conversation order and keeps live items', () => {
  const current = [{
    id: 'new',
    status: 'inProgress',
    items: [{ id: 'live-tool', type: 'commandExecution', aggregatedOutput: 'running' }],
  }];
  const page = [
    { id: 'new', status: 'inProgress', items: [{ id: 'new-user', type: 'userMessage' }] },
    { id: 'old', status: 'completed', items: [{ id: 'old-user', type: 'userMessage' }] },
  ];

  const merged = mergeRecentTurns(current, page);
  assert.deepEqual(merged.map((turn) => turn.id), ['old', 'new']);
  assert.deepEqual(merged[1].items.map((item) => item.id), ['new-user', 'live-tool']);
});

test('uses daemon order and completion status when reopening a cached thread', () => {
  const current = [
    { id: 'stale-old', status: 'completed', items: [{ id: 'stale-user', type: 'userMessage' }] },
    { id: 'stale-running', status: 'inProgress', items: [{ id: 'stale-running-user', type: 'userMessage' }] },
    {
      id: 'latest',
      status: 'inProgress',
      items: [{ id: 'live-tool', type: 'commandExecution', aggregatedOutput: 'retained detail' }],
    },
  ];
  const page = [
    {
      id: 'latest',
      status: 'completed',
      items: [
        { id: 'latest-user', type: 'userMessage' },
        { id: 'latest-agent', type: 'agentMessage', text: 'final response' },
      ],
    },
    { id: 'recent-old', status: 'completed', items: [{ id: 'recent-user', type: 'userMessage' }] },
  ];

  const merged = mergeRecentTurns(current, page);
  assert.deepEqual(merged.map((turn) => turn.id), ['recent-old', 'latest']);
  assert.equal(merged[1].status, 'completed');
  assert.deepEqual(merged[1].items.map((item) => item.id), ['latest-user', 'live-tool', 'latest-agent']);
});

test('labels a steer while queued and after the daemon accepts it', () => {
  assert.equal(optimisticUserMessageLabel({ method: 'turn/start', status: 'pending' }), 'You · sending');
  assert.equal(optimisticUserMessageLabel({ method: 'turn/steer', status: 'pending' }), 'You · steer pending');
  assert.equal(optimisticUserMessageLabel({ method: 'turn/steer', status: 'accepted' }), 'You · steer accepted');
  assert.equal(optimisticUserMessageLabel({ method: 'turn/start', status: 'checking' }), 'You · checking delivery');
  assert.equal(optimisticUserMessageLabel({ method: 'turn/start', status: 'unknown' }), 'You · delivery unknown');
});

test('keeps cached tools between the messages surrounding a steer', () => {
  const items = [
    { id: 'user', type: 'userMessage' },
    { id: 'tool-before', type: 'commandExecution' },
    { id: 'commentary', type: 'agentMessage' },
    { id: 'steer', type: 'userMessage' },
    { id: 'tool-after', type: 'commandExecution' },
    { id: 'reply', type: 'agentMessage' },
  ];
  const turn = { id: 'turn', items };
  const summary = { ...turn, items: items.filter((item) => item.type !== 'commandExecution') };
  assert.deepEqual(mergeRecentTurns([turn], [summary])[0].items, items);
  assert.deepEqual(mergeTurn(turn, summary).items, items);
});

test('turn snapshots correct native user-message order without losing tool detail', () => {
  const user = { id: 'user', type: 'userMessage' };
  const steer = { id: 'steer', type: 'userMessage' };
  const tool = { id: 'tool', type: 'commandExecution', aggregatedOutput: 'retained' };
  const final = { id: 'final', type: 'agentMessage' };
  const result = mergeTurn({ id: 'turn', items: [user, tool, final, steer] },
    { id: 'turn', items: [user, steer, { id: 'tool', type: 'commandExecution' }, final] });
  assert.deepEqual(result.items, [user, steer, tool, final]);
});

test('real summary IDs do not drop or duplicate streamed conversation around tools', () => {
  const user = { id: 'uuid-user', type: 'userMessage', content: [{ type: 'text', text: 'start' }] };
  const before = { id: 'msg_before', type: 'agentMessage', text: 'before', phase: 'commentary' };
  const steer = { id: 'uuid-steer', type: 'userMessage', content: [{ type: 'text', text: 'steer' }] };
  const after = { id: 'msg_after', type: 'agentMessage', text: 'after', phase: 'commentary' };
  const items = [user, before, { id: 'tool-before', type: 'commandExecution' }, steer,
    after, { id: 'tool-after', type: 'commandExecution' }];
  const current = { id: 'turn', items };
  const summary = { id: 'turn', itemsView: 'summary', items: [{ ...user, id: 'item-1' }, { ...after, id: 'item-4' }] };
  assert.deepEqual(mergeRecentTurns([current], [summary])[0].items, items);
  assert.deepEqual(mergeTurn(current, summary).items, items);
});

test('summary matching keeps intentional repeated replies as separate occurrences', () => {
  const first = { id: 'msg_first', type: 'agentMessage', text: 'Checking.', phase: 'commentary' };
  const second = { ...first, id: 'msg_second' };
  const items = [first, { id: 'tool', type: 'commandExecution' }, second];
  const result = mergeRecentTurns([{ id: 'turn', items }], [
    { id: 'turn', itemsView: 'summary', items: [{ ...second, id: 'item-3' }] },
  ]);
  assert.deepEqual(result[0].items, items);
});

test('derives working state without needing tool history', () => {
  assert.equal(threadIsWorking({ status: { type: 'active' }, turns: [] }, null), true);
  assert.equal(threadIsWorking({ status: { type: 'idle' }, turns: [{ status: 'inProgress' }] }, null), true);
  assert.equal(threadIsWorking({ status: { type: 'idle' }, turns: [] }, null), false);
});

test('formats tool activity like a short TUI entry', () => {
  const item = {
    type: 'commandExecution',
    status: 'inProgress',
    command: 'long command',
    aggregatedOutput: 'one\ntwo\nthree\nfour',
  };
  assert.equal(isActivityItem(item), true);
  assert.equal(isActivityItem({ type: 'agentMessage' }), false);
  assert.equal(activityLabel(item), 'Ran command · running');
  assert.equal(activityPreview(item), 'two\nthree\nfour');
});

test('reconciles a submission only against a newly observed matching user item', () => {
  const turns = [{
    id: 'turn-1',
    items: [
      { id: 'known', type: 'userMessage', content: [{ type: 'text', text: 'same prompt' }] },
      { id: 'new', type: 'userMessage', content: [{ type: 'text', text: 'same prompt' }] },
    ],
  }];
  assert.equal(submissionWasDelivered(turns, {
    text: 'same prompt',
    knownUserItemIds: ['known'],
  }), true);
  assert.equal(submissionWasDelivered(turns, {
    text: 'same prompt',
    knownUserItemIds: ['known', 'new'],
  }), false);
  assert.equal(submissionWasDelivered(turns, {
    text: 'same prompt', hasImages: true, knownUserItemIds: ['known'],
  }), false, 'a matching caption does not confirm image delivery');
});
