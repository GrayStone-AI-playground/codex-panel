import { Terminal } from '/vendor/xterm.mjs';
import { FitAddon } from '/vendor/xterm-addon-fit.mjs';
import { terminalKeySequences, withAlt } from './tui-keys.js';
import { shouldResizeTerminal } from './tui-scroll.js';
import {
  clearPanelAccessNotice,
  filterThreads,
  panelReconnectDelay,
  normalizeWorkspace,
  searchThreads,
  workspaceChoices,
} from './ui-helpers.js';

const elements = {
  sidebar: document.querySelector('#sidebar'),
  hostSelect: document.querySelector('#hostSelect'),
  hostDot: document.querySelector('#hostDot'),
  hostStatus: document.querySelector('#hostStatus'),
  workspaceInput: document.querySelector('#workspaceInput'),
  workspaceOptions: document.querySelector('#workspaceOptions'),
  openWorkspace: document.querySelector('#openWorkspace'),
  workspaceStatus: document.querySelector('#workspaceStatus'),
  newThread: document.querySelector('#newThread'),
  threadSearch: document.querySelector('#threadSearch'),
  refreshThreads: document.querySelector('#refreshThreads'),
  threadList: document.querySelector('#threadList'),
  terminal: document.querySelector('#terminal'),
  terminalMessage: document.querySelector('#terminalMessage'),
  messageTitle: document.querySelector('.message-title'),
  messageDetail: document.querySelector('#terminalMessage .muted'),
  restartTerminal: document.querySelector('#restartTerminal'),
  openSidebar: document.querySelector('#openSidebar'),
  closeSidebar: document.querySelector('#closeSidebar'),
  terminalMain: document.querySelector('#terminalMain'),
  mobileKeybar: document.querySelector('#mobileKeybar'),
};

const state = {
  socket: null,
  socketReady: false,
  reconnectTimer: null,
  hosts: [],
  hostId: null,
  workspace: '',
  threads: [],
  selectedThreadId: null,
  terminalRunning: false,
  terminalTarget: null,
  pendingRpc: new Map(),
  nextRequestId: 1,
  refreshTimer: null,
  altModifier: false,
};

const terminal = new Terminal({
  convertEol: false,
  cursorBlink: true,
  cursorStyle: 'bar',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fontSize: 14,
  lineHeight: 1.2,
  minimumContrastRatio: 4.5,
  scrollback: 10000,
  theme: {
    background: '#f7f8f5',
    foreground: '#20251f',
    cursor: '#6f9f2e',
    cursorAccent: '#f7f8f5',
    selectionBackground: '#b9d99088',
    black: '#242923',
    red: '#b43b33',
    green: '#5f8f24',
    yellow: '#9b6d13',
    blue: '#356d9a',
    magenta: '#84558b',
    cyan: '#317b79',
    white: '#d9ddd5',
    brightBlack: '#687066',
    brightRed: '#d2564d',
    brightGreen: '#78ac38',
    brightYellow: '#b98626',
    brightBlue: '#4f86b3',
    brightMagenta: '#9e70a4',
    brightCyan: '#45918f',
    brightWhite: '#ffffff',
  },
});
const fitAddon = new FitAddon();
terminal.loadAddon(fitAddon);
terminal.open(elements.terminal);

terminal.onData((data) => {
  if (!state.terminalRunning) return;
  sendTerminalInput(data);
});

terminal.onResize(({ cols, rows }) => {
  if (!state.terminalRunning) return;
  sendSocket({ type: 'terminal/resize', hostId: state.hostId, cols, rows });
});

terminal.onScroll(() => {
  if (fitDeferred && shouldResizeTerminal(terminal.buffer.active)) requestAnimationFrame(fitTerminal);
});

const resizeObserver = new ResizeObserver(() => fitTerminal());
resizeObserver.observe(elements.terminal);

let terminalTouchY = null;
let terminalTouchRemainder = 0;
let fitDeferred = false;

function syncVisualViewport() {
  const viewport = window.visualViewport;
  const height = viewport?.height || window.innerHeight;
  const offsetTop = viewport?.offsetTop || 0;
  endTerminalTouch();
  document.documentElement.style.setProperty('--visual-viewport-height', `${Math.round(height)}px`);
  document.documentElement.style.setProperty('--visual-viewport-offset-top', `${Math.round(offsetTop)}px`);
  requestAnimationFrame(fitTerminal);
}

window.visualViewport?.addEventListener('resize', syncVisualViewport);
window.visualViewport?.addEventListener('scroll', syncVisualViewport);
window.addEventListener('resize', syncVisualViewport);
syncVisualViewport();

elements.terminal.addEventListener('touchstart', (event) => {
  if (!state.terminalRunning || event.touches.length !== 1) return;
  terminalTouchY = event.touches[0].clientY;
  terminalTouchRemainder = 0;
}, { passive: true });

elements.terminal.addEventListener('touchmove', (event) => {
  if (!state.terminalRunning || terminalTouchY === null || event.touches.length !== 1) return;
  const currentY = event.touches[0].clientY;
  terminalTouchRemainder += currentY - terminalTouchY;
  terminalTouchY = currentY;
  const lines = Math.trunc(terminalTouchRemainder / 18);
  if (lines === 0) return;
  event.preventDefault();
  terminal.scrollLines(-lines);
  terminalTouchRemainder -= lines * 18;
}, { passive: false });

function endTerminalTouch() {
  terminalTouchY = null;
  terminalTouchRemainder = 0;
}

elements.terminal.addEventListener('touchend', endTerminalTouch, { passive: true });
elements.terminal.addEventListener('touchcancel', endTerminalTouch, { passive: true });

function panelSocketUrl() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/ws`;
}

function connectPanel() {
  clearTimeout(state.reconnectTimer);
  const socket = new WebSocket(panelSocketUrl());
  state.socket = socket;

  socket.addEventListener('open', () => {
    clearPanelAccessNotice();
    state.socketReady = true;
  });

  socket.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      showTerminalMessage('Panel error', 'The panel sent an unreadable message.');
      return;
    }
    handlePanelMessage(message);
  });

  socket.addEventListener('close', async () => {
    state.socketReady = false;
    state.terminalRunning = false;
    setMobileKeysVisible(false);
    elements.hostDot.dataset.state = 'offline';
    elements.hostStatus.textContent = 'Panel disconnected; retrying…';
    for (const pending of state.pendingRpc.values()) pending.reject(new Error('Panel connection closed'));
    state.pendingRpc.clear();
    showTerminalMessage(
      'Connection lost',
      state.terminalTarget?.threadId ? 'Reconnecting the selected thread…' : 'The panel is reconnecting…',
      true,
    );
    state.reconnectTimer = setTimeout(connectPanel, await panelReconnectDelay());
  });
}

function sendSocket(message) {
  if (!state.socketReady) throw new Error('Panel is not connected');
  state.socket.send(JSON.stringify(message));
}

function rpc(method, params = {}) {
  const requestId = state.nextRequestId++;
  return new Promise((resolve, reject) => {
    state.pendingRpc.set(requestId, { resolve, reject });
    try {
      sendSocket({ type: 'rpc', requestId, hostId: state.hostId, method, params });
    } catch (error) {
      state.pendingRpc.delete(requestId);
      reject(error);
    }
  });
}

function handlePanelMessage(message) {
  if (message.type === 'welcome') {
    state.hosts = message.hosts;
    renderHosts();
    const remembered = localStorage.getItem('codex-panel-host');
    const first = state.hosts.find((host) => host.id === remembered) || state.hosts[0];
    if (first) selectHost(first.id, { restoreThread: true });
    return;
  }

  if (message.type === 'hosts/list') {
    const selected = state.hostId;
    state.hosts = message.hosts || [];
    renderHosts();
    if (selected && state.hosts.some((host) => host.id === selected)) {
      elements.hostSelect.value = selected;
      renderHostStatus();
    } else if (state.hosts[0]) {
      selectHost(state.hosts[0].id, { restoreThread: true });
    }
    return;
  }

  if (message.type === 'host/status') {
    const host = state.hosts.find((candidate) => candidate.id === message.hostId);
    const wasInitialized = Boolean(host?.status?.initialized);
    if (host) host.status = message.status;
    if (message.hostId === state.hostId) {
      renderHostStatus();
      if (message.status.initialized && !wasInitialized) refreshThreads().catch(showError);
    }
    return;
  }

  if (message.type === 'rpc/result' || message.type === 'rpc/error') {
    const pending = state.pendingRpc.get(message.requestId);
    if (!pending) return;
    state.pendingRpc.delete(message.requestId);
    if (message.type === 'rpc/error') pending.reject(new Error(message.message || 'RPC failed'));
    else pending.resolve(message.result);
    return;
  }

  if (message.type === 'terminal/data') {
    terminal.write(message.data);
    return;
  }

  if (message.type === 'terminal/started') {
    state.terminalRunning = true;
    setMobileKeysVisible(true);
    hideTerminalMessage();
    requestAnimationFrame(() => {
      fitTerminal();
      terminal.focus();
    });
    return;
  }

  if (message.type === 'terminal/exit') {
    state.terminalRunning = false;
    setMobileKeysVisible(false);
    forgetTerminalTarget();
    showTerminalMessage('Codex TUI exited', `Exit code ${message.exitCode ?? 'unknown'}.`, true);
    return;
  }

  if (message.type === 'event' && message.hostId === state.hostId) {
    if (/^(thread\/|turn\/completed)/.test(message.method)) scheduleThreadRefresh();
    return;
  }

  if (message.type === 'error') showError(new Error(message.message || 'Panel error'));
}

async function selectHost(hostId, { restoreThread = false } = {}) {
  if (!hostId) return;
  if (state.terminalRunning) stopTerminal();
  const targetToRestore = restoreThread ? rememberedTerminalTarget(hostId) : null;
  state.hostId = hostId;
  state.workspace = '';
  state.threads = [];
  state.selectedThreadId = targetToRestore?.threadId || null;
  state.terminalTarget = targetToRestore;
  localStorage.setItem('codex-panel-host', hostId);
  elements.hostSelect.value = hostId;
  elements.workspaceInput.value = '';
  renderHostStatus();
  renderThreads();
  if (targetToRestore) {
    showTerminalMessage('Reconnecting selected thread…', 'Restoring the Codex TUI after the panel reconnects.');
  } else {
    showTerminalMessage('Pick a thread or start a new one.', 'The chat area is rendered by the installed Codex TUI.');
  }

  try {
    sendSocket({ type: 'host/connect', hostId });
    await refreshThreads();
    if (targetToRestore) {
      const thread = state.threads.find((candidate) => candidate.id === targetToRestore.threadId);
      if (thread) {
        setWorkspace(thread.cwd);
        startTerminal({ threadId: thread.id, cwd: thread.cwd });
      } else {
        forgetTerminalTarget(hostId);
        state.selectedThreadId = null;
        state.terminalTarget = null;
        renderThreads();
        showTerminalMessage('Pick a thread or start a new one.', 'The previous thread is no longer available.');
      }
    }
  } catch (error) {
    showError(error);
  }
}

async function refreshThreads() {
  const hostId = state.hostId;
  const threads = [];
  const seenCursors = new Set();
  let cursor = null;
  do {
    const result = await rpc('thread/list', {
      limit: 100,
      cursor,
      sortKey: 'updated_at',
      sortDirection: 'desc',
    });
    threads.push(...(result.data || []));
    cursor = result.nextCursor || null;
    if (cursor && seenCursors.has(cursor)) break;
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  if (hostId !== state.hostId) return;
  state.threads = threads;
  if (!state.workspace) {
    const remembered = localStorage.getItem(workspaceStorageKey());
    const initial = remembered || currentHost()?.defaultCwd || state.threads[0]?.cwd || '';
    setWorkspace(initial);
  } else {
    renderWorkspaceOptions();
    renderThreads();
  }
}

function scheduleThreadRefresh() {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(() => refreshThreads().catch(() => {}), 350);
}

function setWorkspace(value) {
  const workspace = normalizeWorkspace(value);
  if (!workspace) {
    showError(new Error('Enter a workspace folder path.'));
    return false;
  }
  if (workspace === state.workspace) {
    elements.workspaceInput.value = workspace;
    return true;
  }
  state.workspace = workspace;
  elements.workspaceInput.value = workspace;
  localStorage.setItem(workspaceStorageKey(), workspace);
  renderWorkspaceOptions();
  renderThreads();
  return true;
}

function openThread(thread) {
  setWorkspace(thread.cwd);
  startTerminal({ threadId: thread.id, cwd: thread.cwd });
}

function newThread() {
  const workspace = normalizeWorkspace(elements.workspaceInput.value) || state.workspace || currentHost()?.defaultCwd;
  if (!setWorkspace(workspace)) return;
  startTerminal({ cwd: workspace });
}

function startTerminal(target) {
  try {
    fitTerminal();
    terminal.reset();
    state.terminalRunning = false;
    setMobileKeysVisible(false);
    state.terminalTarget = target;
    state.selectedThreadId = target.threadId || null;
    rememberTerminalTarget(target);
    renderThreads();
    showTerminalMessage('Starting Codex TUI…', target.threadId ? 'Resuming the selected App Server thread.' : `New thread in ${target.cwd}`);
    sendSocket({
      type: 'terminal/start',
      hostId: state.hostId,
      params: {
        ...target,
        cols: terminal.cols,
        rows: terminal.rows,
      },
    });
    elements.sidebar.classList.remove('open');
  } catch (error) {
    showError(error);
  }
}

function stopTerminal() {
  try {
    sendSocket({ type: 'terminal/stop', hostId: state.hostId });
  } catch {
    // Socket closure also terminates the PTY.
  }
  state.terminalRunning = false;
  setMobileKeysVisible(false);
}

function setMobileKeysVisible(visible) {
  elements.mobileKeybar.hidden = !visible;
  elements.terminalMain.classList.toggle('mobile-keys-open', visible);
  if (!visible) setAltModifier(false);
}

function setAltModifier(active) {
  state.altModifier = active;
  const button = elements.mobileKeybar.querySelector('[data-terminal-modifier="alt"]');
  button?.setAttribute('aria-pressed', String(active));
}

function sendTerminalInput(data, key = null) {
  const output = state.altModifier ? withAlt(data, key) : data;
  setAltModifier(false);
  sendSocket({ type: 'terminal/input', hostId: state.hostId, data: output });
}

function sendMobileKey(event) {
  const modifier = event.target.closest('[data-terminal-modifier]')?.dataset.terminalModifier;
  if (modifier === 'alt' && state.terminalRunning) {
    setAltModifier(!state.altModifier);
    terminal.focus();
    return;
  }
  const button = event.target.closest('[data-terminal-key]');
  const data = terminalKeySequences[button?.dataset.terminalKey];
  if (!data || !state.terminalRunning) return;
  sendTerminalInput(data, button.dataset.terminalKey);
  terminal.focus();
}

function fitTerminal() {
  if (!elements.terminal.clientWidth || !elements.terminal.clientHeight) return;
  if (!shouldResizeTerminal(terminal.buffer.active)) {
    fitDeferred = true;
    return;
  }
  fitDeferred = false;
  try {
    fitAddon.fit();
  } catch {
    // The next ResizeObserver pass will retry after layout settles.
  }
}

function showTerminalMessage(title, detail, restart = false) {
  elements.messageTitle.textContent = title;
  elements.messageDetail.textContent = detail;
  elements.restartTerminal.hidden = !restart || !state.terminalTarget;
  elements.terminalMessage.hidden = false;
}

function hideTerminalMessage() {
  elements.terminalMessage.hidden = true;
}

function showError(error) {
  showTerminalMessage('Could not open Codex TUI', error.message || String(error), Boolean(state.terminalTarget));
}

function currentHost() {
  return state.hosts.find((host) => host.id === state.hostId);
}

function workspaceStorageKey() {
  return `codex-panel-workspace:${state.hostId || 'default'}`;
}

function terminalTargetStorageKey(hostId = state.hostId) {
  return `codex-panel-tui-target:${hostId || 'default'}`;
}

function rememberedTerminalTarget(hostId) {
  try {
    const target = JSON.parse(sessionStorage.getItem(terminalTargetStorageKey(hostId)) || 'null');
    if (typeof target?.threadId !== 'string' || typeof target?.cwd !== 'string') return null;
    return { threadId: target.threadId, cwd: target.cwd };
  } catch {
    return null;
  }
}

function rememberTerminalTarget(target) {
  try {
    if (target?.threadId && target?.cwd) {
      sessionStorage.setItem(terminalTargetStorageKey(), JSON.stringify({ threadId: target.threadId, cwd: target.cwd }));
    } else {
      sessionStorage.removeItem(terminalTargetStorageKey());
    }
  } catch {
    // Session storage can be unavailable in restricted browser modes.
  }
}

function forgetTerminalTarget(hostId = state.hostId) {
  try {
    sessionStorage.removeItem(terminalTargetStorageKey(hostId));
  } catch {
    // Session storage can be unavailable in restricted browser modes.
  }
}

function renderHosts() {
  elements.hostSelect.replaceChildren();
  for (const host of state.hosts) {
    const option = document.createElement('option');
    option.value = host.id;
    option.textContent = host.label;
    elements.hostSelect.append(option);
  }
}

function renderHostStatus() {
  const connected = currentHost()?.status?.initialized;
  elements.hostDot.dataset.state = connected ? 'online' : 'offline';
  elements.hostStatus.textContent = connected ? 'App Server connected' : 'App Server offline; retrying…';
}

function renderWorkspaceOptions() {
  const choices = workspaceChoices(state.threads, currentHost()?.defaultCwd, state.workspace);
  elements.workspaceOptions.replaceChildren();
  for (const workspace of choices) {
    const option = document.createElement('option');
    option.value = workspace;
    elements.workspaceOptions.append(option);
  }
}

function renderThreads() {
  const query = elements.threadSearch.value.trim().toLowerCase();
  const threads = searchThreads(state.threads, query);
  const workspaceThreads = filterThreads(state.threads, state.workspace);
  elements.workspaceStatus.textContent = state.workspace
    ? `${workspaceThreads.length} session${workspaceThreads.length === 1 ? '' : 's'} in this workspace`
    : 'Choose a workspace folder.';
  elements.threadList.replaceChildren();

  if (threads.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted small list-empty';
    empty.textContent = query ? 'No sessions match this search.' : 'No sessions on this host yet.';
    elements.threadList.append(empty);
    return;
  }

  for (const thread of threads) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'thread-row';
    if (thread.id === state.selectedThreadId) button.classList.add('selected');

    const title = document.createElement('span');
    title.className = 'thread-row-title';
    title.textContent = thread.name || thread.preview || 'Untitled thread';
    const meta = document.createElement('span');
    meta.className = 'thread-row-meta';
    const date = new Date((thread.recencyAt || thread.updatedAt || thread.createdAt) * 1000);
    meta.textContent = `${thread.cwd || 'unknown workspace'} · ${formatRelativeDate(date)}`;
    button.append(title, meta);
    button.addEventListener('click', () => openThread(thread));
    elements.threadList.append(button);
  }
}

function formatRelativeDate(date) {
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return 'now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d`;
  return date.toLocaleDateString();
}

elements.hostSelect.addEventListener('change', () => selectHost(elements.hostSelect.value));
elements.openWorkspace.addEventListener('click', () => setWorkspace(elements.workspaceInput.value));
elements.workspaceInput.addEventListener('change', () => setWorkspace(elements.workspaceInput.value));
elements.workspaceInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    setWorkspace(elements.workspaceInput.value);
  }
});
elements.newThread.addEventListener('click', newThread);
elements.refreshThreads.addEventListener('click', () => refreshThreads().catch(showError));
elements.threadSearch.addEventListener('input', renderThreads);
elements.restartTerminal.addEventListener('click', () => state.terminalTarget && startTerminal(state.terminalTarget));
elements.openSidebar.addEventListener('click', () => elements.sidebar.classList.add('open'));
elements.closeSidebar.addEventListener('click', () => {
  elements.sidebar.classList.remove('open');
  requestAnimationFrame(fitTerminal);
});
elements.mobileKeybar.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  event.preventDefault();
  sendMobileKey(event);
});
elements.mobileKeybar.addEventListener('click', (event) => {
  if (event.detail === 0) sendMobileKey(event);
});
window.addEventListener('beforeunload', stopTerminal);

fitTerminal();
connectPanel();
