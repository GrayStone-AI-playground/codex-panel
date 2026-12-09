export function normalizeWorkspace(value) {
  const trimmed = String(value || '').trim();
  if (trimmed.length > 1 && /[\\/]$/.test(trimmed)) return trimmed.slice(0, -1);
  return trimmed;
}

export function parsePanelRoute(search = '') {
  const params = new URLSearchParams(String(search).replace(/^\?/, ''));
  const value = (name) => params.get(name)?.trim() || null;
  return {
    explicit: ['host', 'workspace', 'thread'].some((name) => params.has(name)),
    hostId: value('host'),
    workspace: params.has('workspace') ? normalizeWorkspace(value('workspace')) : null,
    threadId: value('thread'),
  };
}

export function panelRouteHref({ hostId, workspace, threadId } = {}, pathname = '/') {
  const params = new URLSearchParams();
  if (hostId) params.set('host', hostId);
  if (workspace != null) params.set('workspace', normalizeWorkspace(workspace));
  if (threadId) params.set('thread', threadId);
  const query = params.toString();
  return `${pathname || '/'}${query ? `?${query}` : ''}`;
}

export function workspaceChoices(threads, defaultCwd, selectedWorkspace) {
  const choices = [];
  const seen = new Set();
  for (const value of [selectedWorkspace, defaultCwd, ...threads.map((thread) => thread.cwd)]) {
    const workspace = normalizeWorkspace(value);
    if (!workspace || seen.has(workspace)) continue;
    seen.add(workspace);
    choices.push(workspace);
  }
  return choices;
}

export function filterThreads(threads, workspace, query = '') {
  const activeWorkspace = normalizeWorkspace(workspace);
  const search = String(query).trim().toLowerCase();
  return threads.filter((thread) => {
    if (activeWorkspace && normalizeWorkspace(thread.cwd) !== activeWorkspace) return false;
    if (!search) return true;
    const label = thread.name || thread.preview || 'Untitled thread';
    return `${label} ${thread.cwd || ''}`.toLowerCase().includes(search);
  });
}

export function searchThreads(threads, query = '') {
  const search = String(query).trim().toLowerCase();
  if (!search) return [...threads];
  return threads.filter((thread) => {
    const label = thread.name || thread.preview || 'Untitled thread';
    return `${label} ${thread.cwd || ''}`.toLowerCase().includes(search);
  });
}

export function storagePart(value) {
  return encodeURIComponent(String(value || 'default'));
}

export class ThreadStateCache {
  constructor(maxEntries = 12) {
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  get(hostId, threadId) {
    const key = this.key(hostId, threadId);
    const thread = this.entries.get(key);
    if (!thread) return null;
    this.entries.delete(key);
    this.entries.set(key, thread);
    return thread;
  }

  set(hostId, thread) {
    if (!hostId || !thread?.id) return;
    const key = this.key(hostId, thread.id);
    this.entries.delete(key);
    this.entries.set(key, thread);
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
  }

  key(hostId, threadId) {
    return `${hostId}\n${threadId}`;
  }
}

export function parseSlashInput(value) {
  const text = String(value || '');
  if (!text.startsWith('/') || text.includes('\n')) return null;
  const match = text.match(/^\/([^\s]*)(?:\s+(.*))?$/);
  if (!match) return null;
  return {
    commandQuery: match[1].toLowerCase(),
    hasArgument: match[2] !== undefined,
    argumentQuery: match[2] || '',
  };
}

export function mergeTurn(current, incoming) {
  if (!current) return incoming;
  const items = mergeTimelineItems(current.items || [], incoming.items || [], undefined, incoming.itemsView);
  return { ...current, ...incoming, items };
}

export function conversationIdentity(item) {
  if (item.type === 'agentMessage') return JSON.stringify([item.type, item.text || '', item.phase || null]);
  if (item.type !== 'userMessage') return null;
  return JSON.stringify([item.type, (item.content || []).map((part) => {
    if (part.type === 'text') return { type: 'text', text: part.text || '' };
    return part;
  })]);
}

function mergeTimelineItems(cached, incoming, keepMissing = () => true, itemsView) {
  // App Server history reconstructs message IDs as item-N; streaming uses
  // msg_* / UUID IDs. Match within this turn, once per occurrence.
  const available = [...cached];
  incoming = incoming.map((item) => {
    const identity = conversationIdentity(item);
    if (!identity) return item;
    const matches = (entry) => conversationIdentity(entry) === identity;
    let index = available.findIndex((entry) => entry.id === item.id && matches(entry));
    if (index < 0) {
      const candidates = (entry) => matches(entry) && (
        /^item-\d+$/.test(item.id) || /^item-\d+$/.test(entry.id) || item.panelSteer || entry.panelSteer
      );
      index = itemsView === 'summary' && item.type === 'agentMessage'
        ? available.findLastIndex(candidates) : available.findIndex(candidates);
    }
    if (index < 0) return item;
    const match = available.splice(index, 1)[0];
    return { ...item, id: match.id };
  });
  const cachedById = new Map(cached.map((item) => [item.id, item]));
  const items = incoming.map((item) => ({ ...cachedById.get(item.id), ...item }));
  const retainedIds = new Set(items.map((item) => item.id));
  for (const [index, item] of cached.entries()) {
    if (retainedIds.has(item.id) || !keepMissing(item)) continue;
    // Keep omitted activity between its known neighbours, not all at the end.
    const next = cached.slice(index + 1).find((entry) => retainedIds.has(entry.id));
    const previous = cached.slice(0, index).findLast((entry) => retainedIds.has(entry.id));
    const finalIndex = items.findLastIndex((entry) => entry.type === 'agentMessage');
    const position = next ? items.findIndex((entry) => entry.id === next.id)
      : previous ? items.findIndex((entry) => entry.id === previous.id) + 1
        : finalIndex < 0 ? items.length : finalIndex;
    items.splice(position, 0, item);
    retainedIds.add(item.id);
  }
  return items;
}

export function mergeRecentTurns(currentTurns, newestFirstTurns) {
  const currentById = new Map((currentTurns || []).map((turn) => [turn.id, turn]));
  const recent = [...(newestFirstTurns || [])].reverse().map((turn) => {
    const current = currentById.get(turn.id);
    if (!current) return turn;
    const items = mergeTimelineItems(current.items || [], turn.items || [],
      (item) => turn.itemsView === 'summary' || !['userMessage', 'agentMessage'].includes(item.type), turn.itemsView);
    return { ...current, ...turn, items };
  });
  const recentIds = new Set(recent.map((turn) => turn.id));
  const notYetPersisted = recent.length === 0
    ? (currentTurns || []).filter((turn) => !recentIds.has(turn.id) && turn.status === 'inProgress')
    : [];
  return [...recent, ...notYetPersisted];
}

export function optimisticUserMessageLabel(message) {
  if (message.status === 'checking') return 'You · checking delivery';
  if (message.status === 'unknown') return 'You · delivery unknown';
  if (message.method !== 'turn/steer') return 'You · sending';
  return message.status === 'accepted' ? 'You · steer accepted' : 'You · steer pending';
}

export function threadIsWorking(thread, activeTurnId) {
  return Boolean(
    activeTurnId
    || thread?.status?.type === 'active'
    || thread?.turns?.some((turn) => turn.status === 'inProgress'),
  );
}

export function isActivityItem(item) {
  return Boolean(item && ![
    'userMessage',
    'agentMessage',
    'imageView',
    'imageGeneration',
  ].includes(item.type));
}

function textLines(value) {
  return String(value || '').split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
}

function lastLines(value, limit) {
  return textLines(value).slice(-limit).join('\n');
}

export function activityLabel(item) {
  const status = item?.status === 'inProgress' ? ' · running' : '';
  if (item?.type === 'reasoning') return `Thinking${status}`;
  if (item?.type === 'plan') return 'Plan updated';
  if (item?.type === 'commandExecution') return `Ran command${status}`;
  if (item?.type === 'fileChange') return `Changed files${status}`;
  if (item?.type === 'webSearch') return `Searched the web${status}`;
  if (item?.type === 'contextCompaction') return 'Compacted context';
  if (['mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall'].includes(item?.type)) {
    return `Called ${item.tool || 'tool'}${status}`;
  }
  return `${item?.type || 'Activity'}${status}`;
}

export function activityPreview(item, limit = 3) {
  if (item?.panelPreview) return lastLines(item.panelPreview, limit);
  let text = '';
  if (item?.type === 'reasoning') text = [...(item.summary || []), ...(item.content || [])].join('\n');
  else if (item?.type === 'plan') text = item.text;
  else if (item?.type === 'commandExecution') text = item.aggregatedOutput || item.command;
  else if (item?.type === 'fileChange') {
    text = (item.changes || []).map((change) => change.path || change.file || JSON.stringify(change)).join('\n');
  } else if (item?.type === 'webSearch') text = item.query || item.action?.query;
  else if (item?.panelTruncated) text = 'Full result was too large to retain.';
  else if (item?.input !== undefined) text = typeof item.input === 'string' ? item.input : JSON.stringify(item.input);
  else if (item?.arguments !== undefined) text = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments);
  return lastLines(text, limit);
}

export function submissionWasDelivered(turns, submission) {
  // A matching caption alone cannot prove that an attached image was delivered.
  if (submission.hasImages) return false;
  const known = new Set(submission.knownUserItemIds || []);
  for (const turn of turns || []) {
    for (const item of turn.items || []) {
      if (item.type !== 'userMessage' || !item.id || known.has(item.id)) continue;
      const text = (item.content || []).map((entry) => entry.type === 'text' ? entry.text : '').join('\n');
      if (text === submission.text) return true;
    }
  }
  return false;
}

// Authentication belongs to the external gateway. Direct LAN access continues
// to work; only an explicit API denial/redirect displays the sign-in notice.
export function clearPanelAccessNotice() {
  document.querySelector('#panelAccessNotice')?.remove();
}

function showPanelAccessNotice(status) {
  let notice = document.querySelector('#panelAccessNotice');
  if (!notice) {
    notice = document.createElement('aside');
    notice.id = 'panelAccessNotice';
    notice.setAttribute('role', 'alert');
    notice.append(document.createElement('span'), document.createElement('a'));
    document.body.append(notice);
  }
  notice.firstElementChild.textContent = status === 403
    ? 'This account cannot access Panel. Sign in with an allowed account, then retry.'
    : 'Your Panel login has expired. Sign in again to reconnect.';
  const link = notice.lastElementChild;
  // A normal navigation lets the gateway start login and return to this exact
  // tab's host/workspace/thread. Never redirect an API write or resend a turn.
  link.href = location.href;
  link.textContent = status === 403 ? 'Retry access' : 'Sign in again';
}

export async function panelFetch(url, options = {}) {
  const response = await fetch(url, { ...options, redirect: 'manual' });
  const redirected = response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
  if (response.status === 401 || response.status === 403 || redirected) {
    const status = response.status === 403 ? 403 : 401;
    showPanelAccessNotice(status);
    await response.body?.cancel();
    const error = new Error(status === 403 ? 'This account cannot access Panel.' : 'Sign in again to continue.');
    error.code = 'PANEL_ACCESS_REQUIRED';
    error.status = status;
    throw error;
  }
  return response;
}

export async function panelReconnectDelay() {
  // Browsers hide WebSocket handshake status codes. Probe an ordinary protected
  // GET to distinguish expired access from an offline host or backend failure.
  try {
    const response = await panelFetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
  } catch (error) {
    if (error.code === 'PANEL_ACCESS_REQUIRED') return 15000;
  }
  return 1500;
}
