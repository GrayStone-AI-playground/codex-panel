import DOMPurify from '/vendor/purify.mjs';
import { marked } from '/vendor/marked.mjs';
import { imageDraft, clearImageDraft, prepareImages, uploadImages } from './image-input.js';
import { asyncQuestions, questionClientId, questionReply, questionForm, readQuestionDraft, refreshIgnoredQuestions, isQuestionDismissed } from './question-input.js';
import { filePathFromHref, fileLinkMarkup, bindFileCopies } from './file-links.js';
import { PathCompletion } from './path-completion.js';
import { bindDiagrams, collectDiagrams } from './diagrams.js';
import { SessionAttention, sessionIndicators } from './session-attention.js';
import {
  activityLabel,
  activityPreview,
  clearPanelAccessNotice,
  filterThreads,
  isActivityItem,
  mergeRecentTurns,
  mergeTurn,
  normalizeWorkspace,
  optimisticUserMessageLabel,
  panelRouteHref,
  panelFetch,
  panelReconnectDelay,
  parsePanelRoute,
  parseSlashInput,
  storagePart,
  submissionWasDelivered,
  threadIsWorking,
  ThreadStateCache,
  workspaceChoices,
} from './ui-helpers.js';

const recentTurnLimit = 10;
const sessionAttention = new SessionAttention(window.sessionStorage);
const readRpcTimeoutMs = 20000;
const writeRpcTimeoutMs = 35000;
const uncertainRpcMethods = new Set(['thread/start', 'thread/name/set', 'thread/archive', 'thread/unarchive', 'turn/start', 'turn/steer', 'panel/question/answer', 'panel/question/dismiss']);
const markdownRenderer = new marked.Renderer();
markdownRenderer.image = () => '<span class="markdown-image-reference">[Image not loaded]</span>';
const markdownLink = markdownRenderer.link;
markdownRenderer.link = function (token) {
  const path = filePathFromHref(token.href, location.href);
  return path ? fileLinkMarkup(path, this.parser.parseInline(token.tokens)) : markdownLink.call(this, token);
};

const elements = {
  sidebar: document.querySelector('#sidebar'),
  hostSelect: document.querySelector('#hostSelect'),
  hostDot: document.querySelector('#hostDot'),
  hostStatus: document.querySelector('#hostStatus'),
  manageDot: document.querySelector('#manageDot'),
  workspaceInput: document.querySelector('#workspaceInput'),
  workspaceOptions: document.querySelector('#workspaceOptions'),
  workspaceList: document.querySelector('#workspaceList'),
  workspaceDialog: document.querySelector('#workspaceDialog'),
  workspaceSearch: document.querySelector('#workspaceSearch'),
  workspaceResultCount: document.querySelector('#workspaceResultCount'),
  threadScope: document.querySelector('#threadScope'),
  workspaceStatus: document.querySelector('#workspaceStatus'),
  newThread: document.querySelector('#newThread'),
  threadSearch: document.querySelector('#threadSearch'),
  refreshThreads: document.querySelector('#refreshThreads'),
  threadList: document.querySelector('#threadList'),
  showArchived: document.querySelector('#showArchived'),
  threadTitle: document.querySelector('#threadTitle'),
  sessionSettings: document.querySelector('#sessionSettings'),
  sessionDialog: document.querySelector('#sessionDialog'),
  sessionDialogTitle: document.querySelector('#sessionDialogTitle'),
  sessionDialogHost: document.querySelector('#sessionDialogHost'),
  sessionIdentity: document.querySelector('#sessionIdentity'),
  sessionId: document.querySelector('#sessionId'),
  sessionIdStatus: document.querySelector('#sessionIdStatus'),
  sessionPath: document.querySelector('#sessionPath'),
  sessionPathHelp: document.querySelector('#sessionPathHelp'),
  sessionDialogError: document.querySelector('#sessionDialogError'),
  applySessionPath: document.querySelector('#applySessionPath'),
  sessionActions: document.querySelector('#sessionActions'),
  bookmarkThread: document.querySelector('#bookmarkThread'),
  renameThread: document.querySelector('#renameThread'),
  archiveThread: document.querySelector('#archiveThread'),
  threadMeta: document.querySelector('#threadMeta'),
  modelBadge: document.querySelector('#modelBadge'),
  sessionStatus: document.querySelector('#sessionStatus'),
  notice: document.querySelector('#notice'),
  requests: document.querySelector('#requests'),
  conversation: document.querySelector('#conversation'),
  composer: document.querySelector('#composer'),
  attachments: document.querySelector('#attachments'),
  imageFiles: document.querySelector('#imageFiles'),
  attachImage: document.querySelector('#attachImage'),
  slashMenu: document.querySelector('#slashMenu'),
  prompt: document.querySelector('#prompt'),
  draftStatus: document.querySelector('#draftStatus'),
  interrupt: document.querySelector('#interrupt'),
  send: document.querySelector('#send'),
  openSidebar: document.querySelector('#openSidebar'),
  closeSidebar: document.querySelector('#closeSidebar'),
  sidebarBackdrop: document.querySelector('#sidebarBackdrop'),
  imageDialog: document.querySelector('#imageDialog'),
  expandedImage: document.querySelector('#expandedImage'),
  imageDialogCaption: document.querySelector('#imageDialogCaption'),
  closeImageDialog: document.querySelector('#closeImageDialog'),
};

const state = {
  socket: null,
  socketReady: false,
  hosts: [],
  hostId: null,
  workspace: '',
  workspaceInitialized: false,
  threads: [],
  showArchived: false,
  threadListEpoch: 0,
  archivePending: new Set(),
  thread: null,
  runtime: null,
  activeTurnId: null,
  models: [],
  modelOverride: null,
  effortOverride: null,
  slashItems: [],
  slashSelection: 0,
  pendingRpc: new Map(),
  pendingServerRequests: new Map(),
  nextRequestId: 1,
  reconnectTimer: null,
  notices: [],
  submitting: false,
  creatingThread: false,
  images: [],
  imageUrls: [],
  imageBusy: false,
  imageRestoreEpoch: 0,
  imagesReady: Promise.resolve(),
  renaming: false,
  optimisticUserMessages: [],
  loadedImages: new Set(),
  threadCache: new ThreadStateCache(),
  renderedThreadId: null,
  scrollRestore: null,
  scrollRestoreFrame: null,
  openEpoch: 0,
  openingThreadId: null,
  olderHistoryHidden: false,
  suppressPanelRoute: false,
  hostSelectionEpoch: 0,
  pendingHistoryNavigation: false,
  selectionRetryTimer: null,
  selectionRetryDelay: 5000,
};

const slashCommands = [
  { name: 'new', description: 'Start a new thread in this workspace' },
  { name: 'clear', description: 'Start a new thread in this workspace' },
  { name: 'model', description: 'Choose a model from this daemon', choices: 'model' },
  { name: 'reasoning', description: 'Choose the reasoning level', choices: 'reasoning' },
  { name: 'workspace', description: 'Switch folder or type a new path', choices: 'workspace' },
  { name: 'status', description: 'Show current workspace and runtime settings' },
  { name: 'interrupt', description: 'Stop the active turn' },
  { name: 'refresh', description: 'Refresh threads from the daemon' },
  { name: 'help', description: 'Show the commands supported by this panel' },
];

const panelClientId = (() => {
  const key = 'codex-panel-client-id';
  try {
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    const created = crypto.randomUUID();
    sessionStorage.setItem(key, created);
    return created;
  } catch {
    return crypto.randomUUID();
  }
})();

function syncVisualViewport() {
  const viewport = window.visualViewport;
  const height = viewport?.height || window.innerHeight;
  const offsetTop = viewport?.offsetTop || 0;
  document.documentElement.style.setProperty('--visual-viewport-height', `${Math.round(height)}px`);
  document.documentElement.style.setProperty('--visual-viewport-offset-top', `${Math.round(offsetTop)}px`);
}

window.visualViewport?.addEventListener('resize', syncVisualViewport);
window.visualViewport?.addEventListener('scroll', syncVisualViewport);
window.addEventListener('resize', syncVisualViewport);
syncVisualViewport();

function focusPromptOnDesktop() {
  if (!window.matchMedia('(max-width: 760px)').matches) elements.prompt.focus();
}

function currentPanelHref(thread = state.thread) {
  return panelRouteHref({
    hostId: state.hostId,
    workspace: state.workspace,
    threadId: thread?.id || null,
  }, location.pathname);
}

function updateDocumentTitle() {
  const host = currentHost()?.label || state.hostId;
  const subject = state.thread
    ? threadLabel(state.thread)
    : state.workspace
      ? workspaceName(state.workspace)
      : null;
  document.title = [subject, host, 'Codex Panel'].filter(Boolean).join(' — ');
}

function syncPanelRoute() {
  updateDocumentTitle();
  if (state.suppressPanelRoute || state.pendingHistoryNavigation || !state.hostId) return;
  const href = currentPanelHref();
  if (`${location.pathname}${location.search}` !== href) history.replaceState(null, '', href);
}

function pushPanelRoute(route) {
  if (state.pendingHistoryNavigation) return;
  const href = panelRouteHref(route, location.pathname);
  if (`${location.pathname}${location.search}` !== href) history.pushState(null, '', href);
}

async function restoreHistoryRoute() {
  // Finish sending to the original session before applying the latest Back/Forward destination.
  if (state.submitting || state.creatingThread) {
    setTimeout(restoreHistoryRoute, 50);
    return;
  }
  state.pendingHistoryNavigation = false;
  const route = parsePanelRoute(location.search);
  const hostId = route.hostId || state.hosts[0]?.id;
  if (!hostId) return; // The welcome message will restore the URL when connected.
  state.showArchived = false;
  elements.showArchived.checked = false;
  await selectHost(hostId, {
    targetWorkspace: route.workspace,
    targetThreadId: route.threadId,
    explicitRoute: true,
  });
}

window.addEventListener('popstate', () => {
  if (state.pendingHistoryNavigation) return;
  state.pendingHistoryNavigation = true;
  restoreHistoryRoute();
});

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
    setPanelConnection(true);
  });

  socket.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      showNotice('Panel sent an unreadable message.', 'error');
      return;
    }
    handlePanelMessage(message);
  });

  socket.addEventListener('close', async () => {
    state.socketReady = false;
    state.pendingServerRequests.clear();
    renderServerRequests();
    setPanelConnection(false);
    for (const pending of state.pendingRpc.values()) {
      clearTimeout(pending.timeout);
      const error = new Error(`Panel connection closed during ${pending.method}`);
      error.code = 'PANEL_CONNECTION_CLOSED';
      error.uncertain = uncertainRpcMethods.has(pending.method);
      pending.reject(error);
    }
    state.pendingRpc.clear();
    state.reconnectTimer = setTimeout(connectPanel, await panelReconnectDelay());
  });
}

function sendSocket(message) {
  if (!state.socketReady) throw new Error('Panel is not connected');
  state.socket.send(JSON.stringify(message));
}

function rpc(method, params = {}, { operationId = null, uploadId = null, hostId = state.hostId } = {}) {
  const requestId = state.nextRequestId++;
  return new Promise((resolve, reject) => {
    const timeoutMs = uncertainRpcMethods.has(method) || method === 'turn/interrupt'
      ? writeRpcTimeoutMs
      : readRpcTimeoutMs;
    const timeout = setTimeout(() => {
      if (!state.pendingRpc.delete(requestId)) return;
      const error = new Error(`${method} did not answer in time`);
      error.code = 'RPC_TIMEOUT';
      error.uncertain = uncertainRpcMethods.has(method);
      reject(error);
    }, timeoutMs);
    state.pendingRpc.set(requestId, { resolve, reject, timeout, method });
    try {
      sendSocket({
        type: 'rpc',
        requestId,
        clientId: panelClientId,
        operationId,
        uploadId,
        hostId,
        method,
        params,
      });
    } catch (error) {
      state.pendingRpc.delete(requestId);
      clearTimeout(timeout);
      reject(error);
    }
  });
}

function handlePanelMessage(message) {
  if (message.type === 'savedSessions/changed') {
    applySavedSessions(message.snapshot);
    return;
  }
  if (message.type === 'welcome') {
    applySavedSessions(message.savedSessions, true);
    migrateSavedSessions();
    state.hosts = message.hosts;
    renderHosts();
    const route = parsePanelRoute(location.search);
    const remembered = localStorage.getItem('codex-panel-host');
    const hostId = route.hostId || state.hosts.find((host) => host.id === remembered)?.id || state.hosts[0]?.id;
    const routeMatchesHost = hostId && (!route.hostId || route.hostId === hostId);
    if (hostId) selectHost(hostId, {
      restoreThread: !route.explicit,
      targetWorkspace: routeMatchesHost ? route.workspace : null,
      targetThreadId: routeMatchesHost ? route.threadId : null,
      explicitRoute: routeMatchesHost && route.explicit,
    });
    return;
  }

  if (message.type === 'hosts/list') {
    const selected = state.hostId;
    const wasAvailable = state.hosts.some(host => host.id === selected);
    state.hosts = message.hosts;
    renderHosts();
    if (selected) {
      elements.hostSelect.value = selected;
      renderHostStatus();
      if (!currentHost() && state.thread) {
        state.openingThreadId = state.thread.id;
        state.runtime = null;
        state.activeTurnId = null;
        renderThread();
      }
      if (!wasAvailable && state.hosts.some(host => host.id === selected)) restoreHistoryRoute();
    } else if (state.hosts[0]) {
      selectHost(state.hosts[0].id, { restoreThread: true });
    }
    return;
  }

  if (message.type === 'host/status') {
    const host = state.hosts.find((candidate) => candidate.id === message.hostId);
    const wasInitialized = Boolean(host?.status?.initialized);
    if (host) host.status = message.status;
    if (!message.status.connected) {
      for (const [key, request] of state.pendingServerRequests) {
        if (request.hostId === message.hostId) state.pendingServerRequests.delete(key);
      }
      renderServerRequests();
    }
    if (message.hostId === state.hostId) {
      renderHostStatus();
      renderThreads();
      if (message.status.initialized && !wasInitialized && !state.suppressPanelRoute && !state.creatingThread) {
        const selectedThreadId = state.thread?.id;
        const selectionEpoch = state.openEpoch;
        Promise.all([refreshThreads(), refreshModels()])
          .then(() => selectionEpoch === state.openEpoch && message.hostId === state.hostId && selectedThreadId && openThread(selectedThreadId))
          .catch(() => { if (selectionEpoch === state.openEpoch) retrySelectedSession(); });
      }
    }
    return;
  }

  if (message.type === 'rpc/result' || message.type === 'rpc/error') {
    const pending = state.pendingRpc.get(message.requestId);
    if (!pending) return;
    state.pendingRpc.delete(message.requestId);
    clearTimeout(pending.timeout);
    if (message.type === 'rpc/error') {
      const error = new Error(message.message || 'RPC failed');
      error.code = message.code;
      error.uncertain = Boolean(message.uncertain);
      pending.reject(error);
    } else pending.resolve(message.result);
    return;
  }

  if (message.type === 'event') {
    sessionAttention.event(message.hostId, message.method, message.params || {});
    if (message.method === 'serverRequest/resolved') {
      state.pendingServerRequests.delete(requestKey(message.hostId, message.params.requestId));
      renderServerRequests();
    }
    if (message.hostId === state.hostId) handleDaemonEvent(message.method, message.params);
    scheduleReadCurrentSession();
    return;
  }

  if (message.type === 'server/request') {
    const key = requestKey(message.hostId, message.request.id);
    state.pendingServerRequests.set(key, { hostId: message.hostId, ...message.request });
    renderServerRequests();
    return;
  }

  if (message.type === 'server/resolved') {
    state.pendingServerRequests.delete(requestKey(message.hostId, message.serverRequestId));
    renderServerRequests();
    return;
  }

  if (message.type === 'error') showNotice(message.message || 'Panel error', 'error');
}

function setPanelConnection(connected) {
  elements.manageDot.dataset.state = connected ? 'online' : 'offline';
  if (!connected) {
    elements.hostDot.dataset.state = 'offline';
    elements.hostStatus.textContent = 'Panel disconnected; retrying…';
  }
  renderThreads();
}

function retrySelectedSession() {
  clearTimeout(state.selectionRetryTimer);
  const epoch = state.openEpoch;
  const delay = state.selectionRetryDelay;
  state.selectionRetryTimer = setTimeout(() => {
    if (epoch !== state.openEpoch || !state.socketReady || !currentHost()) return;
    if (state.submitting) { retrySelectedSession(); return; }
    state.selectionRetryDelay = Math.min(delay * 2, 30000);
    const route = parsePanelRoute(location.search);
    selectHost(state.hostId, { targetWorkspace: route.workspace, targetThreadId: route.threadId, explicitRoute: true });
  }, delay);
}

function cachedSelection(hostId, threadId) {
  const cached = state.threadCache.get(hostId, threadId);
  if (cached) return cached;
  try {
    const saved = JSON.parse(sessionStorage.getItem('codex-panel-selection') || 'null');
    if (saved?.hostId === hostId && saved.thread?.id === threadId) return saved.thread;
  } catch { /* Tab storage may be unavailable. */ }
  return { id: threadId, turns: [] };
}

async function selectHost(hostId, {
  restoreThread = false,
  targetWorkspace = null,
  targetThreadId = null,
  explicitRoute = false,
  navigate = false,
} = {}) {
  if (!hostId) return;
  if (navigate) state.selectionRetryDelay = 5000;
  if (state.submitting) {
    elements.hostSelect.value = state.hostId;
    showNotice('Wait for the current upload/send to finish before switching hosts. Other tabs can work independently.');
    return;
  }
  persistCurrentContext();
  clearTimeout(state.selectionRetryTimer);
  if (navigate) pushPanelRoute({ hostId, workspace: targetWorkspace, threadId: targetThreadId });
  const hostSelectionEpoch = ++state.hostSelectionEpoch;
  sendThreadView(null);
  state.suppressPanelRoute = true;
  state.hostId = hostId;
  renderHosts();
  state.imageRestoreEpoch += 1;
  state.imageBusy = true;
  setComposerImages([]);
  localStorage.setItem('codex-panel-host', hostId);
  elements.hostSelect.value = hostId;
  state.workspace = normalizeWorkspace(targetWorkspace);
  state.workspaceInitialized = targetWorkspace !== null;
  state.threads = [];
  state.thread = targetThreadId ? cachedSelection(hostId, targetThreadId) : null;
  state.runtime = null;
  state.activeTurnId = null;
  state.models = [];
  state.modelOverride = null;
  state.effortOverride = null;
  state.renderedThreadId = null;
  state.openingThreadId = targetThreadId;
  state.olderHistoryHidden = false;
  const selectionEpoch = ++state.openEpoch;
  elements.workspaceInput.value = state.workspace;
  restoreDraft();
  hideSlashMenu();
  renderHostStatus();
  renderThreads();
  renderThread();
  renderServerRequests();

  try {
    if (!currentHost()) throw new Error('Selected machine unavailable; waiting for it to reconnect.');
    sendSocket({ type: 'host/connect', hostId });
    await Promise.all([refreshThreads(), refreshModels()]);
    if (selectionEpoch !== state.openEpoch || hostId !== state.hostId) return;
    localStorage.setItem(workspaceStorageKey(), state.workspace);
    const pending = readPendingSubmission(hostId);
    const pendingForRoute = pending && (!explicitRoute || (targetThreadId && pending.threadId === targetThreadId))
      ? pending
      : null;
    const remembered = rememberedThreadId(hostId, state.workspace);
    const threadIdToRestore = targetThreadId || pendingForRoute?.threadId || (restoreThread && !state.showArchived
      ? (state.threads.some((thread) => thread.id === remembered) ? remembered : null)
        || filterThreads(state.threads, state.workspace)[0]?.id
      : null);
    if (threadIdToRestore) {
      await openThread(threadIdToRestore);
    } else {
      restoreDraft();
    }
    if (pendingForRoute) await resumePendingSubmission();
  } catch (error) {
    if (state.hostSelectionEpoch === hostSelectionEpoch) {
      showNotice(userFacingError(error), 'error');
      retrySelectedSession();
    }
  } finally {
    if (state.hostSelectionEpoch === hostSelectionEpoch) {
      state.suppressPanelRoute = false;
      syncPanelRoute();
    }
  }
}

async function refreshThreads() {
  const hostId = state.hostId;
  const epoch = ++state.threadListEpoch;
  const archived = state.showArchived;
  const threads = [];
  const seenCursors = new Set();
  let cursor = null;
  do {
    const result = await rpc('thread/list', {
      limit: 100,
      cursor,
      sortKey: 'updated_at',
      sortDirection: 'desc',
      useStateDbOnly: true,
      archived,
    });
    if (hostId !== state.hostId || epoch !== state.threadListEpoch) return;
    threads.push(...(result.data || []));
    cursor = result.nextCursor || null;
    if (cursor && seenCursors.has(cursor)) break;
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  if (hostId !== state.hostId || epoch !== state.threadListEpoch) return;
  state.threads = threads;
  if (!state.workspaceInitialized) {
    const remembered = localStorage.getItem(workspaceStorageKey());
    const initialWorkspace = remembered ?? state.threads[0]?.cwd ?? currentHost()?.defaultCwd ?? '';
    setWorkspace(initialWorkspace, { clearThread: false, persist: false });
  } else {
    renderWorkspaceOptions();
  }
  renderThreads();
}

async function refreshModels() {
  const hostId = state.hostId;
  try {
    const result = await rpc('model/list', {});
    if (hostId !== state.hostId) return;
    state.models = result.data || [];
    renderModelBadge();
  } catch {
    elements.modelBadge.textContent = 'daemon default';
  }
}

async function openThread(threadId, { navigate = false } = {}) {
  if (!threadId) return;
  if (navigate) state.selectionRetryDelay = 5000;
  if (state.submitting && state.thread?.id !== threadId) {
    showNotice('Wait for the current message to finish sending before switching sessions.', 'error');
    return null;
  }
  persistCurrentContext();
  clearTimeout(state.selectionRetryTimer);
  const openEpoch = ++state.openEpoch;
  const hostId = state.hostId;
  const summary = state.threads.find((thread) => thread.id === threadId);
  if (navigate) pushPanelRoute({
    hostId,
    workspace: state.workspace ? summary?.cwd || state.workspace : '',
    threadId,
  });
  const cached = cachedSelection(hostId, threadId);
  state.openingThreadId = threadId;
  state.olderHistoryHidden = false;
  state.runtime = null;
  state.activeTurnId = null;
  state.thread = { ...(cached || {}), ...(summary || { id: threadId }), turns: cached?.turns || [] };
  sendThreadView(threadId);
  if (state.workspace && summary?.cwd) setWorkspace(summary.cwd, { clearThread: false, persist: false });
  syncPanelRoute();
  restoreDraft();
  renderThread();
  renderThreads();
  try {
    const result = await rpc('thread/resume', {
      threadId,
      excludeTurns: true,
      persistExtendedHistory: true,
    });
    if (openEpoch !== state.openEpoch || hostId !== state.hostId) return null;
    state.runtime = result;
    const liveTurns = state.thread?.id === threadId ? state.thread.turns : [];
    state.thread = { ...result.thread, turns: liveTurns };
    if (state.workspace) setWorkspace(result.thread.cwd, { clearThread: false, persist: false });
    state.modelOverride = result.model || null;
    state.effortOverride = result.reasoningEffort || null;

    const history = await rpc('thread/turns/list', {
      threadId,
      limit: recentTurnLimit,
      sortDirection: 'desc',
      itemsView: 'summary',
    });
    if (openEpoch !== state.openEpoch || hostId !== state.hostId) return null;
    state.thread.turns = mergeRecentTurns(state.thread.turns, history.data || []);
    state.threadCache.set(hostId, state.thread);
    state.olderHistoryHidden = Boolean(history.nextCursor);
    state.activeTurnId = state.thread.turns.find((turn) => turn.status === 'inProgress')?.id || null;
    state.openingThreadId = null;
    state.selectionRetryDelay = 5000;
    rememberThread(threadId, state.hostId, state.workspace);
    sessionAttention.follow(hostId, threadId);
    restoreDraft();
    clearNotice();
    renderModelBadge();
    renderThread();
    renderThreads();
    syncPanelRoute();
    focusPromptOnDesktop();
    setSidebarOpen(false);
    return result.thread;
  } catch (error) {
    if (openEpoch === state.openEpoch && hostId === state.hostId) {
      state.openingThreadId = threadId;
      renderThread();
      syncPanelRoute();
      showNotice(userFacingError(error), 'error');
      retrySelectedSession();
    }
    throw error;
  }
}

async function createThread({ preserveSettings = false, restoreComposer = true, operationId = null, cwd = null } = {}) {
  if (state.creatingThread) throw new Error('A new session is already being created.');
  if (!state.socketReady || !currentHost()) throw new Error('Wait for this machine to reconnect before creating a session.');
  persistCurrentContext();
  const host = currentHost();
  const hostId = state.hostId;
  const selectionEpoch = ++state.openEpoch;
  ++state.hostSelectionEpoch;
  state.suppressPanelRoute = false;
  clearTimeout(state.selectionRetryTimer);
  const params = {
    experimentalRawEvents: false,
    persistExtendedHistory: true,
  };
  const workspace = cwd === null
    ? normalizeWorkspace(elements.workspaceInput.value) || state.workspace || host?.defaultCwd
    : normalizeWorkspace(cwd);
  if (workspace) {
    params.cwd = workspace;
  }
  if (preserveSettings && state.modelOverride) params.model = state.modelOverride;
  let result;
  state.creatingThread = true;
  elements.newThread.disabled = true;
  try {
    result = await rpc('thread/start', params, { operationId, hostId });
  } catch (error) {
    if (selectionEpoch === state.openEpoch && hostId === state.hostId && state.openingThreadId) retrySelectedSession();
    throw error;
  } finally {
    state.creatingThread = false;
    elements.newThread.disabled = false;
  }
  if (selectionEpoch !== state.openEpoch || hostId !== state.hostId) return result.thread;
  state.openingThreadId = null;
  state.olderHistoryHidden = false;
  const actualWorkspace = result.thread.cwd || result.cwd || workspace || '';
  pushPanelRoute({ hostId, workspace: actualWorkspace, threadId: result.thread.id });
  state.runtime = result;
  state.thread = result.thread;
  setWorkspace(actualWorkspace, { clearThread: false, persist: false });
  sessionAttention.follow(state.hostId, result.thread.id);
  sendThreadView(result.thread.id);
  state.modelOverride = result.model || (preserveSettings ? state.modelOverride : null);
  state.effortOverride = result.reasoningEffort || (preserveSettings ? state.effortOverride : null);
  state.activeTurnId = null;
  mergeThreadSummary(result.thread);
  rememberThread(result.thread.id, state.hostId, state.workspace);
  if (restoreComposer) restoreDraft();
  renderWorkspaceOptions();
  renderModelBadge();
  renderThread();
  renderThreads();
  syncPanelRoute();
  clearNotice();
  focusPromptOnDesktop();
  setSidebarOpen(false);
  return result.thread;
}

async function submitPrompt() {
  if (state.submitting || state.creatingThread || state.imageBusy || state.openingThreadId) return;
  const sourceText = elements.prompt.value;
  const text = sourceText.trim();
  if (!text && !state.images.length) return;
  const sourceDraftKey = draftStorageKey();
  const previousPending = readPendingSubmission();
  if (previousPending?.deliveryUnknown) {
    const delivered = await reconcileSubmission(previousPending, { attempts: 1 });
    if (delivered && text === previousPending.text) return;
    if (!delivered) {
      if (!window.confirm('The previous send could not be confirmed. Sending again may duplicate it. Retry with a new request?')) return;
      removeOptimisticUserMessage(previousPending.id);
      clearPendingSubmission(previousPending.hostId);
    }
  }
  try {
    const slashResult = state.images.length ? false : await runSlashCommand(text);
    if (slashResult) {
      if (slashResult !== 'keep') {
        clearDraft(sourceDraftKey);
        clearDraft(draftStorageKey());
        elements.prompt.value = '';
        saveDraft();
      }
      updateSlashMenu();
      return;
    }
  } catch (error) {
    showNotice(userFacingError(error), 'error');
    return;
  }

  const submission = {
    id: crypto.randomUUID(),
    hostId: state.hostId,
    workspace: state.thread?.cwd || state.workspace,
    threadId: state.thread?.id || null,
    text,
    hasImages: state.images.length > 0,
    imageIds: state.images.map((image) => image.id),
    sourceDraftKey,
    method: null,
    expectedTurnId: null,
    createdAt: Date.now(),
    knownUserItemIds: currentUserItemIds(),
  };
  if (submission.hasImages) {
    state.submitting = true;
    renderDraftStatus();
    try {
      await imageDraft(`send:${submission.id}`, state.images);
    } catch {
      showNotice('Cannot save images for sending. Your draft is still here; check browser storage and retry.', 'error');
      return;
    } finally {
      state.submitting = false;
      renderDraftStatus();
    }
  }
  if (!writePendingSubmission(submission)) {
    if (submission.hasImages) imageDraft(`send:${submission.id}`, []).catch(() => {});
    return;
  }
  if (previousPending?.hasImages) imageDraft(`send:${previousPending.id}`, []).catch(() => {});
  await deliverSubmission(submission);
}

async function deliverSubmission(submission) {
  if (state.submitting || submission.hostId !== state.hostId) return;
  state.submitting = true;
  elements.send.disabled = true;
  elements.draftStatus.textContent = 'Sending…';
  try {
    if (!submission.threadId) {
      await createThread({
        preserveSettings: true,
        restoreComposer: false,
        operationId: `${submission.id}:thread`,
      });
      submission.threadId = state.thread.id;
      submission.workspace = state.workspace;
      if (!writePendingSubmission(submission)) throw new Error('Could not save the new session for send recovery.');
    } else if (state.thread?.id !== submission.threadId) {
      const opened = await openThread(submission.threadId);
      if (!opened || state.thread?.id !== submission.threadId) {
        throw new Error('The selected session changed before this message was sent. The message is still in your draft.');
      }
    }

    const input = submission.text ? [{ type: 'text', text: submission.text, text_elements: [] }] : [];
    if (submission.hasImages) {
      const images = await imageDraft(`send:${submission.id}`);
      if (!images.length) throw new Error('Saved image attachments are missing. Reattach the images before sending.');
      elements.draftStatus.textContent = 'Uploading images…';
      const uploaded = await uploadImages(submission.hostId, images, (percent) => {
        elements.draftStatus.textContent = `Uploading images… ${percent}%`;
      });
      submission.uploadId = uploaded.id;
      input.push(...uploaded.images, { type: 'text', text: uploaded.note, text_elements: [] });
    }
    submission.input = input;
    if (!submission.method) {
      submission.method = state.activeTurnId ? 'turn/steer' : 'turn/start';
      submission.expectedTurnId = state.activeTurnId || null;
      if (!Array.isArray(submission.knownUserItemIds)) submission.knownUserItemIds = currentUserItemIds();
      if (!writePendingSubmission(submission)) throw new Error('Could not save the pending message. Nothing was sent.');
    }

    addOptimisticUserMessage(submission);
    setOptimisticUserMessageStatus(submission.id, 'pending');
    // Uploads can take minutes. Keep any new draft typed while they run.
    if (elements.prompt.value.trim() === submission.text) elements.prompt.value = '';
    setComposerImages([]);
    saveDraft();
    renderThread();

    if (submission.method === 'turn/steer') {
      const result = await rpc('turn/steer', {
        threadId: submission.threadId,
        expectedTurnId: submission.expectedTurnId,
        input,
      }, { operationId: `${submission.id}:send`, uploadId: submission.uploadId });
      markOptimisticUserMessageAccepted(submission.id, result.panelSteer);
      renderThread();
    } else {
      const params = { threadId: submission.threadId, input };
      if (state.modelOverride) params.model = state.modelOverride;
      if (state.effortOverride) params.effort = state.effortOverride;
      const result = await rpc('turn/start', params, { operationId: `${submission.id}:send`, uploadId: submission.uploadId });
      state.activeTurnId = result.turn.id;
      upsertTurn(result.turn);
    }
    completeSubmission(submission);
    renderThread();
  } catch (error) {
    if (error.uncertain) {
      submission.deliveryUnknown = true;
      writePendingSubmission(submission);
      setOptimisticUserMessageStatus(submission.id, 'checking');
      renderThread();
      const delivered = await reconcileSubmission(submission);
      if (!delivered) {
        setOptimisticUserMessageStatus(submission.id, 'unknown');
        if (!elements.prompt.value) elements.prompt.value = submission.text;
        await restoreSubmissionImages(submission);
        saveDraft();
        showNotice('Delivery could not be confirmed. The message is still saved; use Send to retry explicitly.', 'error');
        renderThread();
      }
      return;
    }
    removeOptimisticUserMessage(submission.id);
    if (!elements.prompt.value) elements.prompt.value = submission.text;
    await restoreSubmissionImages(submission);
    saveDraft();
    showNotice(error.message, 'error');
  } finally {
    state.submitting = false;
    elements.send.disabled = Boolean(state.openingThreadId) || state.imageBusy;
    renderDraftStatus();
  }
}

async function resumePendingSubmission() {
  await state.imagesReady;
  const submission = readPendingSubmission();
  if (!submission || submission.hostId !== state.hostId) return;
  if (!elements.prompt.value) elements.prompt.value = submission.text;
  await restoreSubmissionImages(submission);
  saveDraft();
  if (submission.method) {
    addOptimisticUserMessage(submission);
    const delivered = await reconcileSubmission(submission, { attempts: 1 });
    if (delivered) return;
    if (submission.deliveryUnknown || submission.hasImages) {
      setOptimisticUserMessageStatus(submission.id, 'unknown');
      renderThread();
      showNotice('An earlier send is still unconfirmed. The message was not sent again automatically.', 'error');
      submission.deliveryUnknown = true;
      writePendingSubmission(submission);
      return;
    }
  }
  await deliverSubmission(submission);
}

async function runSlashCommand(text) {
  if (!text.startsWith('/')) return false;
  const match = text.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
  if (!match) return false;
  const command = match[1].toLowerCase();
  const argument = (match[2] || '').trim();

  if (command === 'new' || command === 'clear') {
    await createThread();
    return true;
  }
  if (command === 'model') {
    if (!argument) {
      elements.prompt.value = '/model ';
      updateSlashMenu();
      return 'keep';
    }
    const model = state.models.find((candidate) => candidate.model === argument || candidate.id === argument);
    if (!model || model.hidden) {
      showNotice(`Model is not available on this daemon: ${argument}`, 'error');
      return 'keep';
    }
    state.modelOverride = model.model;
    const efforts = reasoningEffortsForModel(model.model);
    if (state.effortOverride && !efforts.some((effort) => effort.value === state.effortOverride)) {
      state.effortOverride = model.defaultReasoningEffort || null;
    }
    renderModelBadge();
    renderThread();
    showNotice(`Model set to ${model.displayName || model.model}.`, 'info');
    return true;
  }
  if (command === 'reasoning' || command === 'effort') {
    if (!argument) {
      elements.prompt.value = '/reasoning ';
      updateSlashMenu();
      return 'keep';
    }
    const efforts = reasoningEffortsForModel(currentModelId());
    const effort = efforts.find((candidate) => candidate.value === argument);
    if (!effort) {
      showNotice(`Reasoning level is not available for this model: ${argument}`, 'error');
      return 'keep';
    }
    state.effortOverride = effort.value;
    renderModelBadge();
    renderThread();
    showNotice(`Reasoning set to ${effort.label}.`, 'info');
    return true;
  }
  if (command === 'workspace' || command === 'cwd') {
    if (!argument) {
      elements.prompt.value = '/workspace ';
      updateSlashMenu();
      return 'keep';
    }
    await switchWorkspace(argument);
    showNotice(`Workspace set to ${state.workspace}.`, 'info');
    return true;
  }
  if (command === 'status') {
    const status = [
      `Workspace: ${state.workspace || 'not selected'}`,
      `Model: ${currentModelId() || 'daemon default'}`,
      `Reasoning: ${state.effortOverride || state.runtime?.reasoningEffort || 'daemon default'}`,
      `Turn: ${state.activeTurnId ? 'running' : 'idle'}`,
    ].join(' · ');
    showNotice(status, 'info');
    return true;
  }
  if (command === 'interrupt') {
    await interruptTurn();
    return true;
  }
  if (command === 'refresh') {
    await refreshThreads();
    return true;
  }
  if (command === 'help') {
    showNotice(slashCommands.map((entry) => `/${entry.name}`).join(' · '), 'info');
    return true;
  }
  showNotice(`/${command} is not implemented in this thin panel.`, 'error');
  return true;
}

function currentModelId() {
  if (state.modelOverride) return state.modelOverride;
  if (state.runtime?.model) return state.runtime.model;
  return state.models.find((model) => model.isDefault && !model.hidden)?.model || null;
}

function reasoningEffortsForModel(modelId) {
  const model = state.models.find((candidate) => candidate.model === modelId || candidate.id === modelId);
  return (model?.supportedReasoningEfforts || []).map((entry) => {
    if (typeof entry === 'string') return { value: entry, label: entry, description: '' };
    const value = entry.reasoningEffort || entry.effort;
    return { value, label: value, description: entry.description || '' };
  }).filter((entry) => entry.value);
}

function slashMenuItems() {
  const parsed = parseSlashInput(elements.prompt.value);
  if (!parsed) return [];
  const exactCommand = slashCommands.find((command) => command.name === parsed.commandQuery);

  if (parsed.hasArgument && exactCommand?.choices === 'model') {
    const query = parsed.argumentQuery.toLowerCase();
    return state.models
      .filter((model) => !model.hidden)
      .filter((model) => `${model.model} ${model.displayName || ''}`.toLowerCase().includes(query))
      .map((model) => ({
        kind: 'choice',
        command: 'model',
        value: model.model,
        label: model.displayName || model.model,
        detail: model.model,
        description: model.description || '',
      }));
  }

  if (parsed.hasArgument && exactCommand?.choices === 'reasoning') {
    const query = parsed.argumentQuery.toLowerCase();
    return reasoningEffortsForModel(currentModelId())
      .filter((effort) => effort.value.toLowerCase().includes(query))
      .map((effort) => ({
        kind: 'choice',
        command: 'reasoning',
        value: effort.value,
        label: effort.label,
        description: effort.description,
      }));
  }

  if (parsed.hasArgument && exactCommand?.choices === 'workspace') {
    const typed = normalizeWorkspace(parsed.argumentQuery);
    const known = workspaceChoices(state.threads, currentHost()?.defaultCwd, state.workspace);
    const choices = known
      .filter((workspace) => workspace.toLowerCase().includes(typed.toLowerCase()))
      .map((workspace) => ({
        kind: 'choice',
        command: 'workspace',
        value: workspace,
        label: workspace,
        description: `${filterThreads(state.threads, workspace).length} threads`,
      }));
    if (typed && !known.includes(typed)) {
      choices.unshift({
        kind: 'choice',
        command: 'workspace',
        value: typed,
        label: typed,
        description: 'Use this new folder path',
      });
    }
    return choices;
  }

  if (parsed.hasArgument) return [];
  return slashCommands
    .filter((command) => command.name.includes(parsed.commandQuery))
    .map((command) => ({ kind: 'command', ...command, label: `/${command.name}` }));
}

function updateSlashMenu({ preserveSelection = false } = {}) {
  state.slashItems = slashMenuItems();
  if (!preserveSelection) state.slashSelection = 0;
  state.slashSelection = Math.min(state.slashSelection, Math.max(0, state.slashItems.length - 1));
  elements.slashMenu.replaceChildren();
  elements.slashMenu.hidden = state.slashItems.length === 0;

  state.slashItems.forEach((item, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'slash-item';
    if (index === state.slashSelection) button.classList.add('selected');
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', index === state.slashSelection ? 'true' : 'false');

    const heading = document.createElement('span');
    heading.className = 'slash-item-heading';
    heading.textContent = item.label;
    if (item.detail && item.detail !== item.label) {
      const detail = document.createElement('span');
      detail.className = 'slash-item-detail';
      detail.textContent = item.detail;
      heading.append(detail);
    }
    const description = document.createElement('span');
    description.className = 'slash-item-description';
    description.textContent = item.description || '';
    button.append(heading, description);
    button.addEventListener('mouseenter', () => {
      setSlashSelection(index);
    });
    button.addEventListener('click', () => chooseSlashItem(item));
    elements.slashMenu.append(button);
  });

  elements.slashMenu.querySelector('.slash-item.selected')?.scrollIntoView({ block: 'nearest' });
}

function setSlashSelection(index) {
  if (state.slashItems.length === 0) return;
  state.slashSelection = (index + state.slashItems.length) % state.slashItems.length;
  [...elements.slashMenu.querySelectorAll('.slash-item')].forEach((button, buttonIndex) => {
    const selected = buttonIndex === state.slashSelection;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-selected', selected ? 'true' : 'false');
  });
  elements.slashMenu.querySelector('.slash-item.selected')?.scrollIntoView({ block: 'nearest' });
}

function hideSlashMenu() {
  state.slashItems = [];
  state.slashSelection = 0;
  elements.slashMenu.hidden = true;
  elements.slashMenu.replaceChildren();
}

async function chooseSlashItem(item) {
  if (item.kind === 'command' && item.choices) {
    elements.prompt.value = `/${item.name} `;
    saveDraft();
    elements.prompt.focus();
    updateSlashMenu();
    return;
  }

  const commandText = item.kind === 'choice'
    ? `/${item.command} ${item.value}`
    : `/${item.name}`;
  const sourceDraftKey = draftStorageKey();
  try {
    const result = await runSlashCommand(commandText);
    if (result !== 'keep') {
      clearDraft(sourceDraftKey);
      clearDraft(draftStorageKey());
      elements.prompt.value = '';
    }
    saveDraft();
  } catch (error) {
    showNotice(error.message, 'error');
  }
  updateSlashMenu();
  elements.prompt.focus();
}

async function interruptTurn() {
  if (!state.thread || !state.activeTurnId) return;
  try {
    await rpc('turn/interrupt', {
      threadId: state.thread.id,
      turnId: state.activeTurnId,
    });
  } catch (error) {
    showNotice(error.message, 'error');
  }
}

function applyThreadName(hostId, threadId, name) {
  const cached = state.threadCache.get(hostId, threadId);
  if (cached) cached.name = name;
  if (state.hostId !== hostId) return;
  const summary = state.threads.find((thread) => thread.id === threadId);
  if (summary) summary.name = name;
  if (state.thread?.id === threadId) {
    state.thread.name = name;
    if (!state.openingThreadId) elements.threadTitle.textContent = threadLabel(state.thread);
    updateDocumentTitle();
  }
  renderThreads();
}

async function renameThread() {
  if (!state.thread || state.openingThreadId || state.renaming) return;
  const hostId = state.hostId;
  const threadId = state.thread.id;
  const input = window.prompt('Rename session', threadLabel(state.thread));
  if (input === null) return;
  const name = input.trim();
  if (!name) {
    showNotice('Enter a session name.', 'error');
    return;
  }
  if (name === state.thread.name) return;
  state.renaming = true;
  elements.renameThread.disabled = true;
  try {
    await rpc('thread/name/set', { threadId, name });
    applyThreadName(hostId, threadId, name);
  } catch (error) {
    showNotice(error.uncertain
      ? 'Rename could not be confirmed. Refresh the session list to check the saved name.'
      : userFacingError(error), 'error');
  } finally {
    state.renaming = false;
    elements.renameThread.disabled = !state.thread || Boolean(state.openingThreadId);
  }
}

function applyThreadArchive(hostId, threadId, archived) {
  if (hostId !== state.hostId) return;
  if (archived && state.thread?.id === threadId) {
    persistCurrentContext();
    forgetThread();
    forgetThread(hostId, state.thread.cwd);
    state.openEpoch += 1;
    state.openingThreadId = null;
    state.thread = null;
    state.runtime = null;
    state.activeTurnId = null;
    state.modelOverride = null;
    state.effortOverride = null;
    sendThreadView(null);
    restoreDraft();
    renderThread();
    renderModelBadge();
    syncPanelRoute();
  }
  if (archived !== state.showArchived) state.threads = state.threads.filter((thread) => thread.id !== threadId);
  renderThreads();
}

async function archiveThread(thread, archived) {
  if (!thread) return;
  const hostId = state.hostId;
  const key = `${hostId}\n${thread.id}`;
  if (state.archivePending.has(key) || state.submitting || state.openingThreadId) return;
  if (archived && threadIsWorking(state.thread?.id === thread.id ? state.thread : thread)) return;
  if (archived && !window.confirm(`Archive “${threadLabel(thread)}”? Its history is kept and can be restored. Codex may also archive its sub-agent sessions.`)) return;
  state.archivePending.add(key);
  renderThreads();
  try {
    await rpc(archived ? 'thread/archive' : 'thread/unarchive', { threadId: thread.id });
    applyThreadArchive(hostId, thread.id, archived);
    if (hostId === state.hostId) await refreshThreads();
  } catch (error) {
    if (hostId === state.hostId) showNotice(error.uncertain
      ? 'Archive change could not be confirmed. Refresh the session list to check before trying again.'
      : userFacingError(error), 'error');
  } finally {
    state.archivePending.delete(key);
    renderThreads();
  }
}

function handleDaemonEvent(method, params) {
  const selectedThreadId = state.thread?.id;
  let renderConversation = false;
  if (method === 'turn/started' || method === 'turn/completed') {
    const summary = state.threads.find(thread => thread.id === params.threadId);
    if (summary) summary.status = { type: method === 'turn/started' ? 'active' : 'idle' };
  }

  if (method === 'thread/archived' || method === 'thread/unarchived') {
    applyThreadArchive(state.hostId, params.threadId, method === 'thread/archived');
    refreshThreads().catch((error) => showNotice(userFacingError(error), 'error'));
    return false;
  } else if (method === 'thread/started' && !state.showArchived) {
    mergeThreadSummary(params.thread);
  } else if (method === 'thread/name/updated') {
    applyThreadName(state.hostId, params.threadId, params.threadName ?? null);
  } else if (method === 'thread/status/changed') {
    const summary = state.threads.find((thread) => thread.id === params.threadId);
    if (summary) summary.status = params.status;
    if (selectedThreadId === params.threadId) state.thread.status = params.status;
    renderSessionStatus();
    renderThreads();
  } else if (params.threadId && params.threadId !== selectedThreadId) {
    if (method === 'turn/completed') refreshThreads().catch(() => {});
    renderThreads();
    return;
  } else if (method === 'panel/question/accepted') {
    consumeOptimisticUserMessage(params.threadId, params.item, params.turnId);
    const turn = ensureTurn(params.turnId);
    if (!turn.items.some((item) => item.id === params.item.id || (item.type === 'userMessage' && item.clientId === params.item.clientId))) {
      const anchor = params.afterItemIds?.findLast((id) => turn.items.some((item) => item.id === id));
      const index = anchor ? turn.items.findIndex((item) => item.id === anchor) + 1 : turn.items.length;
      turn.items.splice(index, 0, params.item);
    }
    renderConversation = true;
  } else if (method === 'turn/started') {
    for (const item of params.turn.items || []) {
      if (item.type === 'userMessage') consumeOptimisticUserMessage(params.threadId, item, params.turn.id);
    }
    state.activeTurnId = params.turn.id;
    upsertTurn(params.turn);
    renderConversation = true;
  } else if (method === 'turn/completed') {
    for (const item of params.turn.items || []) {
      if (item.type === 'userMessage') consumeOptimisticUserMessage(params.threadId, item, params.turn.id);
    }
    upsertTurn(params.turn);
    if (state.activeTurnId === params.turn.id) state.activeTurnId = null;
    state.thread.status = { type: 'idle' };
    const summary = state.threads.find((thread) => thread.id === params.threadId);
    if (summary) summary.status = { type: 'idle' };
    refreshThreads().catch(() => {});
    renderConversation = true;
  } else if (method === 'item/started' || method === 'item/completed') {
    if (params.item.type === 'userMessage') consumeOptimisticUserMessage(params.threadId, params.item, params.turnId);
    upsertItem(params.turnId, params.item);
    renderConversation = !updateRenderedItem(params.turnId, params.item.id);
  } else if (method === 'item/agentMessage/delta') {
    appendItemText(params.turnId, params.itemId, 'text', params.delta, 'agentMessage');
    renderConversation = !updateRenderedItem(params.turnId, params.itemId);
  } else if (method === 'item/reasoning/summaryTextDelta') {
    appendIndexedText(params.turnId, params.itemId, 'summary', params.summaryIndex, params.delta);
    renderConversation = !updateRenderedItem(params.turnId, params.itemId);
  } else if (method === 'item/reasoning/textDelta') {
    appendIndexedText(params.turnId, params.itemId, 'content', params.contentIndex, params.delta);
    renderConversation = !updateRenderedItem(params.turnId, params.itemId);
  } else if (method === 'item/commandExecution/outputDelta') {
    appendItemText(params.turnId, params.itemId, 'aggregatedOutput', params.delta, 'commandExecution');
    renderConversation = !updateRenderedItem(params.turnId, params.itemId);
  } else if (method === 'panel/item/activityPreview') {
    const turn = ensureTurn(params.turnId);
    const item = turn?.items.find((candidate) => candidate.id === params.itemId);
    if (item) item.panelPreview = params.preview;
    renderConversation = !updateRenderedItem(params.turnId, params.itemId);
  } else if (method === 'turn/plan/updated') {
    const text = params.plan.map((step) => `${step.status === 'completed' ? '✓' : step.status === 'inProgress' ? '→' : '·'} ${step.step}`).join('\n');
    const itemId = `plan-${params.turnId}`;
    upsertItem(params.turnId, { id: itemId, type: 'plan', text });
    renderConversation = !updateRenderedItem(params.turnId, itemId);
  } else if (method === 'error' || method === 'warning' || method === 'configWarning') {
    showNotice(params.message || params.error?.message || JSON.stringify(params), 'error');
  }

  if (renderConversation) renderThread();
  renderServerRequests();
  renderThreads();
}

function upsertTurn(turn) {
  if (!state.thread) return;
  const index = state.thread.turns.findIndex((candidate) => candidate.id === turn.id);
  if (index === -1) state.thread.turns.push(turn);
  else state.thread.turns[index] = mergeTurn(state.thread.turns[index], turn);
}

function updateRenderedItem(turnId, itemId) {
  if (!state.thread || state.openingThreadId || state.renderedThreadId !== state.thread.id) return false;
  const turn = state.thread.turns.find((candidate) => candidate.id === turnId);
  const index = turn?.items?.findIndex((candidate) => candidate.id === itemId) ?? -1;
  if (index < 0) return false;
  const item = turn.items[index];
  const renderKey = itemRenderKey(turnId, item, index);
  const current = [...elements.conversation.querySelectorAll('.item[data-render-key]')]
    .find((element) => element.dataset.renderKey === renderKey);
  if (!current) return false;

  const scrollState = currentScrollState();
  const detailOpen = current.querySelector(':scope > .tool-details')?.open;
  const restoreFocus = current.contains(document.activeElement);
  const replacement = renderItem(item, renderKey, detailOpen, collectDiagrams(current));
  current.replaceWith(replacement);
  if (restoreFocus) replacement.querySelector('summary')?.focus({ preventScroll: true });
  restoreConversationScroll(scrollState);
  saveScrollState();
  return true;
}

function addOptimisticUserMessage(submission) {
  if (state.optimisticUserMessages.some((message) => message.id === submission.id)) return;
  state.optimisticUserMessages.push({
    id: submission.id,
    hostId: submission.hostId,
    threadId: submission.threadId,
    text: submission.text,
    input: submission.input || [
      ...(submission.text ? [{ type: 'text', text: submission.text }] : []),
      ...(submission.imageIds || []).map(() => ({ type: 'image' })),
    ],
    method: submission.method,
    turnId: submission.expectedTurnId,
    knownUserItemIds: submission.knownUserItemIds || [],
    afterItemIds: state.thread?.turns.find((turn) => turn.id === submission.expectedTurnId)?.items.map((item) => item.id) || [],
    status: 'pending',
  });
}

function currentUserItemIds() {
  return (state.thread?.turns || []).flatMap((turn) => (
    (turn.items || []).filter((item) => item.type === 'userMessage' && item.id).map((item) => item.id)
  ));
}

function setOptimisticUserMessageStatus(id, status) {
  const message = state.optimisticUserMessages.find((candidate) => candidate.id === id);
  if (message) message.status = status;
}

function completeSubmission(submission) {
  clearPendingSubmission(submission.hostId);
  if (submission.hasImages) {
    imageDraft(`send:${submission.id}`, []).catch(() => {});
    const imageIds = submission.imageIds || [];
    const targetKey = draftStorageKey(submission.hostId, submission.workspace, submission.threadId);
    for (const key of new Set([submission.sourceDraftKey || targetKey, targetKey])) {
      clearImageDraft(key, imageIds).catch(() => {});
    }
    setComposerImages(state.images.filter((image) => !imageIds.includes(image.id)));
  }
  if (!elements.prompt.value || elements.prompt.value === submission.text) {
    clearDraft(draftStorageKey(submission.hostId, submission.workspace, submission.threadId));
    clearDraft(draftStorageKey(submission.hostId, submission.workspace, null));
    elements.prompt.value = '';
  }
  saveDraft();
}

async function reconcileSubmission(submission, { attempts = 2 } = {}) {
  if (!submission.threadId || submission.hostId !== state.hostId) return false;
  setOptimisticUserMessageStatus(submission.id, 'checking');
  renderThread();
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const currentTurns = state.thread?.id === submission.threadId ? state.thread.turns : [];
      if (submissionWasDelivered(currentTurns, submission)) {
        removeOptimisticUserMessage(submission.id);
        completeSubmission(submission);
        renderThread();
        showNotice('Message delivery confirmed.', 'info');
        return true;
      }
      const history = await rpc('thread/turns/list', {
        threadId: submission.threadId,
        limit: recentTurnLimit,
        sortDirection: 'desc',
        itemsView: 'summary',
      });
      if (state.thread?.id === submission.threadId) {
        state.thread.turns = mergeRecentTurns(state.thread.turns, history.data || []);
        state.activeTurnId = state.thread.turns.find((turn) => turn.status === 'inProgress')?.id || null;
      }
      if (submissionWasDelivered(history.data || [], submission)) {
        removeOptimisticUserMessage(submission.id);
        completeSubmission(submission);
        renderThread();
        showNotice('Message delivery confirmed.', 'info');
        return true;
      }
    } catch {
      // The original message remains saved while delivery cannot be checked.
    }
    if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return false;
}

function removeOptimisticUserMessage(id) {
  state.optimisticUserMessages = state.optimisticUserMessages.filter((message) => message.id !== id);
}

function markOptimisticUserMessageAccepted(id, position) {
  const message = state.optimisticUserMessages.find((candidate) => candidate.id === id);
  if (!message) return;
  const turn = state.thread?.turns.find((candidate) => candidate.id === message.turnId);
  if (!turn) return;
  const item = {
    id: position?.id || `panel-steer-${message.id}:send`,
    type: 'userMessage',
    content: message.input || [{ type: 'text', text: message.text }],
    panelSteer: true,
    optimisticLabel: 'You · steer accepted',
    ...position?.item,
  };
  if (turn.items.some((entry) => entry.id === item.id || (item.clientId && entry.type === 'userMessage' && entry.clientId === item.clientId))) {
    removeOptimisticUserMessage(id);
    return;
  }
  // An acknowledged steer belongs here, before subsequent activity, not in
  // the pending footer until the whole turn finishes.
  const finalIndex = turn.status === 'completed' ? turn.items.findLastIndex((entry) => entry.type === 'agentMessage') : -1;
  const anchors = position?.afterItemIds?.length ? position.afterItemIds : message.afterItemIds;
  const anchor = anchors.findLast((itemId) => turn.items.some((entry) => entry.id === itemId));
  const index = anchor ? turn.items.findIndex((entry) => entry.id === anchor) + 1
    : finalIndex < 0 ? turn.items.length : finalIndex;
  turn.items.splice(index, 0, item);
  removeOptimisticUserMessage(id);
}

function consumeOptimisticUserMessage(threadId, item, turnId) {
  const text = (item.content || []).filter((entry) => entry.type === 'text').map((entry) => entry.text).join('\n');
  const index = state.optimisticUserMessages.findIndex((message) => (
    message.hostId === state.hostId
    && message.threadId === threadId
    && (!message.turnId || message.turnId === turnId)
    && !message.knownUserItemIds.includes(item.id)
    && ((message.input || []).filter((entry) => entry.type === 'text').map((entry) => entry.text).join('\n') || message.text) === text
    && (message.input || []).filter((entry) => entry.type === 'image' || entry.type === 'localImage').length === (item.content || []).filter((entry) => entry.type === 'image' || entry.type === 'localImage').length
  ));
  if (index >= 0) {
    if (state.optimisticUserMessages[index].method === 'turn/steer' && !item.optimisticLabel) item.optimisticLabel = 'You · steer accepted';
    state.optimisticUserMessages.splice(index, 1);
  }
  // A native message replaces an acknowledgement-only fallback. Its daemon
  // position is authoritative; do not keep or hide a second copy at the bottom.
  const turn = state.thread?.turns.find((candidate) => candidate.id === turnId);
  if (!turn || item.panelSteer || turn.items.some((entry) => entry.id === item.id)) return;
  const fallback = turn.items.findIndex((entry) => entry.panelSteer
    && (entry.content || []).filter((part) => part.type === 'text').map((part) => part.text).join('\n') === text
    && (entry.content || []).filter((part) => part.type === 'image' || part.type === 'localImage').length === (item.content || []).filter((part) => part.type === 'image' || part.type === 'localImage').length);
  if (fallback >= 0) {
    turn.items.splice(fallback, 1);
    item.optimisticLabel = 'You · steer accepted';
  }
}

function ensureTurn(turnId) {
  let turn = state.thread?.turns.find((candidate) => candidate.id === turnId);
  if (!turn && state.thread) {
    turn = { id: turnId, items: [], status: 'inProgress' };
    state.thread.turns.push(turn);
  }
  return turn;
}

function upsertItem(turnId, item) {
  const turn = ensureTurn(turnId);
  if (!turn) return;
  const index = turn.items.findIndex((candidate) => candidate.id === item.id);
  if (index === -1) turn.items.push(item);
  else turn.items[index] = { ...turn.items[index], ...item };
}

function appendItemText(turnId, itemId, field, delta, type) {
  const turn = ensureTurn(turnId);
  if (!turn) return;
  let item = turn.items.find((candidate) => candidate.id === itemId);
  if (!item) {
    item = { id: itemId, type, [field]: '' };
    turn.items.push(item);
  }
  item[field] = `${item[field] || ''}${delta || ''}`;
}

function appendIndexedText(turnId, itemId, field, index, delta) {
  const turn = ensureTurn(turnId);
  if (!turn) return;
  let item = turn.items.find((candidate) => candidate.id === itemId);
  if (!item) {
    item = { id: itemId, type: 'reasoning', summary: [], content: [] };
    turn.items.push(item);
  }
  if (!Array.isArray(item[field])) item[field] = [];
  item[field][index] = `${item[field][index] || ''}${delta || ''}`;
}

function mergeThreadSummary(thread) {
  if (state.showArchived) return;
  const index = state.threads.findIndex((candidate) => candidate.id === thread.id);
  if (index === -1) state.threads.unshift(thread);
  else state.threads[index] = { ...state.threads[index], ...thread };
  renderWorkspaceOptions();
}

function currentHost() {
  return state.hosts.find((host) => host.id === state.hostId);
}

function sendThreadView(threadId, hostId = state.hostId) {
  if (!state.socketReady || !hostId) return;
  try {
    sendSocket({ type: 'thread/view', hostId, threadId: threadId || null });
  } catch {
    // The next resume reconnects the view after a dropped Panel connection.
  }
}

function workspaceStorageKey() {
  return `codex-panel-workspace:${state.hostId || 'default'}`;
}

function threadStorageKey(hostId = state.hostId, workspace = state.workspace) {
  return `codex-panel-thread:${storagePart(hostId)}:${storagePart(normalizeWorkspace(workspace))}`;
}

function rememberedThreadId(hostId = state.hostId, workspace = state.workspace) {
  try {
    return sessionStorage.getItem(threadStorageKey(hostId, workspace));
  } catch {
    return null;
  }
}

function rememberThread(threadId, hostId = state.hostId, workspace = state.workspace) {
  if (!threadId) return;
  try {
    sessionStorage.setItem(threadStorageKey(hostId, workspace), threadId);
  } catch {
    // Session storage can be unavailable in restricted browser modes.
  }
}

function forgetThread(hostId = state.hostId, workspace = state.workspace) {
  try {
    sessionStorage.removeItem(threadStorageKey(hostId, workspace));
  } catch {
    // Session storage can be unavailable in restricted browser modes.
  }
}

function draftStorageKey(hostId = state.hostId, workspace = state.thread?.cwd || state.workspace, threadId = state.thread?.id) {
  return `codex-panel-draft:${storagePart(hostId)}:${storagePart(normalizeWorkspace(workspace))}:${storagePart(threadId || 'new')}`;
}

function saveDraft() {
  if (!state.hostId) return;
  try {
    const key = draftStorageKey();
    if (elements.prompt.value) localStorage.setItem(key, elements.prompt.value);
    else localStorage.removeItem(key);
  } catch {
    // Local storage can be unavailable in restricted browser modes.
  }
  renderDraftStatus();
}

function setComposerImages(images) {
  for (const url of state.imageUrls) URL.revokeObjectURL(url);
  state.imageUrls = [];
  state.images = images;
  elements.attachments.replaceChildren();
  elements.attachments.hidden = images.length === 0;
  document.querySelector('#uploadPolicy').hidden = images.length === 0;
  document.querySelector('#uploadDiskWarning').hidden = true;
  if (images.length) checkUploadDisk(state.hostId);
  for (const attachment of images) {
    const card = document.createElement('div');
    card.className = 'attachment';
    const image = document.createElement('img');
    const url = URL.createObjectURL(attachment.blob);
    state.imageUrls.push(url);
    image.src = url;
    image.alt = attachment.name;
    const label = document.createElement('span');
    label.textContent = `${attachment.name} · ${attachment.width} × ${attachment.height}`;
    label.title = label.textContent;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove ${attachment.name}`);
    remove.addEventListener('click', async () => {
      if (state.imageBusy || state.submitting) return;
      const key = draftStorageKey();
      const epoch = state.imageRestoreEpoch;
      const remaining = state.images.filter((entry) => entry.id !== attachment.id);
      state.imageBusy = true;
      renderDraftStatus();
      try {
        await imageDraft(key, remaining);
        if (epoch === state.imageRestoreEpoch && key === draftStorageKey()) setComposerImages(remaining);
      } catch {
        showNotice('Could not save the attachment change. Please retry.', 'error');
      } finally {
        if (epoch === state.imageRestoreEpoch) state.imageBusy = false;
        renderDraftStatus();
      }
    });
    card.append(image, label, remove);
    elements.attachments.append(card);
  }
}

async function checkUploadDisk(hostId) {
  try {
    const results = await Promise.all(['/api/storage', `/api/storage?host=${encodeURIComponent(hostId)}`].map(async (url) => {
      const response = await panelFetch(url, { signal: AbortSignal.timeout(30000) });
      if (!response.ok) return null;
      return response.json();
    }));
    if (hostId !== state.hostId || !state.images.length) return;
    const warning = document.querySelector('#uploadDiskWarning');
    const [panel, selected] = results;
    warning.hidden = !results.some((disk) => disk && disk.free < 5 * 1024 ** 3)
      && !(selected && selected.protected >= selected.cap);
    warning.textContent = panel?.free < 5 * 1024 ** 3
      ? 'Panel host disk space is low — check Manage.' : 'Selected host image storage is low/full — check Manage.';
  } catch { /* Upload admission still checks live space on the host. */ }
}

function restoreImageDraft() {
  const key = draftStorageKey();
  const epoch = ++state.imageRestoreEpoch;
  setComposerImages([]);
  state.imageBusy = true;
  state.imagesReady = imageDraft(key).then((images) => {
    if (epoch === state.imageRestoreEpoch && key === draftStorageKey()) setComposerImages(images);
  }).catch(() => {
    if (epoch === state.imageRestoreEpoch) showNotice('Image draft storage is unavailable in this browser.', 'error');
  }).finally(() => {
    if (epoch === state.imageRestoreEpoch) {
      state.imageBusy = false;
      renderDraftStatus();
    }
  });
}

async function addImages(files) {
  if (!files.length) return;
  if (state.imageBusy || state.submitting || state.openingThreadId) {
    showNotice('Wait for the current image or message to finish loading, then attach again.', 'info');
    return;
  }
  const key = draftStorageKey();
  const epoch = state.imageRestoreEpoch;
  const existing = [...state.images];
  state.imageBusy = true;
  renderDraftStatus();
  try {
    const images = await prepareImages(files, existing);
    await imageDraft(key, images);
    if (epoch === state.imageRestoreEpoch && key === draftStorageKey()) setComposerImages(images);
  } catch (error) {
    showNotice(error.message || 'Could not save images. Check browser storage.', 'error');
  } finally {
    if (epoch === state.imageRestoreEpoch) state.imageBusy = false;
    renderDraftStatus();
  }
}

async function restoreSubmissionImages(submission) {
  if (!submission.hasImages || submission.hostId !== state.hostId || (submission.threadId && submission.threadId !== state.thread?.id)) return;
  try {
    const images = await imageDraft(`send:${submission.id}`);
    if (submission.hostId !== state.hostId || (submission.threadId && submission.threadId !== state.thread?.id)) return;
    if (state.images.length && !state.images.every((image) => images.some((saved) => saved.id === image.id))) return;
    setComposerImages(images);
    await imageDraft(draftStorageKey(), images);
  } catch {
    showNotice('Could not restore pending images. They were not sent again.', 'error');
  }
}

function restoreDraft() {
  restoreImageDraft();
  try {
    elements.prompt.value = localStorage.getItem(draftStorageKey()) || '';
  } catch {
    elements.prompt.value = '';
  }
  updateSlashMenu();
  renderDraftStatus();
}

function clearDraft(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Local storage can be unavailable in restricted browser modes.
  }
}

function renderDraftStatus() {
  renderArchiveButton();
  elements.attachImage.disabled = state.submitting || state.imageBusy || Boolean(state.openingThreadId);
  elements.send.disabled = state.submitting || state.imageBusy || Boolean(state.openingThreadId);
  if (state.submitting) return;
  if (state.imageBusy) {
    elements.draftStatus.textContent = 'Saving/loading images…';
    return;
  }
  elements.draftStatus.textContent = elements.prompt.value || state.images.length
    ? 'Draft saved in this browser'
    : 'Ctrl/Cmd+Enter sends · Enter adds a line';
}

function pendingSubmissionStorageKey(hostId = state.hostId) {
  return `codex-panel-pending:${storagePart(hostId)}`;
}

function writePendingSubmission(submission) {
  try {
    const { input, ...saved } = submission;
    sessionStorage.setItem(pendingSubmissionStorageKey(submission.hostId), JSON.stringify(saved));
    return true;
  } catch {
    showNotice('Cannot save this send for recovery. Check browser storage before retrying.', 'error');
    return false;
  }
}

function readPendingSubmission(hostId = state.hostId) {
  try {
    const key = pendingSubmissionStorageKey(hostId);
    let raw = sessionStorage.getItem(key);
    if (!raw) {
      raw = localStorage.getItem(key);
      if (raw) {
        sessionStorage.setItem(key, raw);
        localStorage.removeItem(key);
      }
    }
    const submission = JSON.parse(raw || 'null');
    if (!submission || submission.hostId !== hostId || typeof submission.id !== 'string' || typeof submission.text !== 'string') return null;
    return submission;
  } catch {
    return null;
  }
}

function clearPendingSubmission(hostId = state.hostId) {
  try {
    const key = pendingSubmissionStorageKey(hostId);
    sessionStorage.removeItem(key);
    localStorage.removeItem(key);
  } catch {
    // Local storage can be unavailable in restricted browser modes.
  }
}

function scrollStorageKey(threadId = state.thread?.id, hostId = state.hostId) {
  return `codex-panel-scroll:${storagePart(hostId)}:${storagePart(threadId)}`;
}

function currentScrollState() {
  const distance = elements.conversation.scrollHeight - elements.conversation.scrollTop - elements.conversation.clientHeight;
  const readingTool = document.activeElement?.closest?.('.tool-details[open]');
  const containerTop = elements.conversation.getBoundingClientRect().top;
  const anchor = [...elements.conversation.querySelectorAll('.item[data-render-key]')]
    .find((item) => item.getBoundingClientRect().bottom > containerTop);
  return {
    top: elements.conversation.scrollTop,
    nearBottom: distance < 120 && !readingTool,
    anchorKey: anchor?.dataset.renderKey || null,
    anchorOffset: anchor ? anchor.getBoundingClientRect().top - containerTop : null,
  };
}

function saveScrollState() {
  if (!state.thread?.id || state.openingThreadId) return;
  try {
    sessionStorage.setItem(scrollStorageKey(), JSON.stringify(currentScrollState()));
  } catch {
    // Session storage can be unavailable in restricted browser modes.
  }
}

function readScrollState(threadId) {
  try {
    const value = JSON.parse(sessionStorage.getItem(scrollStorageKey(threadId)) || 'null');
    if (!value || !Number.isFinite(value.top)) return { top: 0, nearBottom: true };
    return {
      top: Math.max(0, value.top),
      nearBottom: Boolean(value.nearBottom),
      anchorKey: typeof value.anchorKey === 'string' ? value.anchorKey : null,
      anchorOffset: Number.isFinite(value.anchorOffset) ? value.anchorOffset : null,
    };
  } catch {
    return { top: 0, nearBottom: true };
  }
}

function persistCurrentContext() {
  state.threadCache.set(state.hostId, state.thread);
  if (state.thread) {
    try {
      sessionStorage.setItem('codex-panel-selection', JSON.stringify({ hostId: state.hostId,
        thread: { id: state.thread.id, cwd: state.thread.cwd, name: threadLabel(state.thread), turns: [] } }));
    } catch { /* Tab storage may be unavailable. */ }
  }
  saveDraft();
  saveScrollState();
}

function setWorkspace(value, { clearThread = true, persist = true } = {}) {
  const workspace = normalizeWorkspace(value);
  if (workspace === state.workspace && state.workspaceInitialized) {
    elements.workspaceInput.value = workspace;
    return true;
  }

  if (persist) persistCurrentContext();
  state.workspace = workspace;
  state.workspaceInitialized = true;
  elements.workspaceInput.value = workspace;
  localStorage.setItem(workspaceStorageKey(), workspace);

  if (clearThread && workspace && state.thread && normalizeWorkspace(state.thread.cwd) !== workspace) {
    state.openEpoch += 1;
    state.openingThreadId = null;
    state.thread = null;
    state.runtime = null;
    state.activeTurnId = null;
    state.modelOverride = null;
    state.effortOverride = null;
    sendThreadView(null);
  }
  if (state.thread) rememberThread(state.thread.id, state.hostId, workspace);

  renderWorkspaceOptions();
  renderThreads();
  renderThread();
  renderModelBadge();
  if (!state.thread) restoreDraft();
  syncPanelRoute();
  return true;
}

async function switchWorkspace(value) {
  if (state.submitting) {
    elements.workspaceInput.value = state.workspace;
    showNotice('Wait for the message to finish sending before switching workspaces.', 'error');
    return false;
  }
  const workspace = normalizeWorkspace(value);
  if (workspace === state.workspace && state.workspaceInitialized) return true;
  const threadIdForRoute = !workspace || normalizeWorkspace(state.thread?.cwd) === workspace ? state.thread?.id : null;
  pushPanelRoute({ hostId: state.hostId, workspace, threadId: threadIdForRoute });
  if (!setWorkspace(workspace)) return false;
  if (!state.workspace || state.showArchived) return true;
  const threadId = rememberedThreadId();
  if (!threadId || !state.threads.some((thread) => thread.id === threadId)) return true;
  try {
    await openThread(threadId);
  } catch {
    forgetThread();
  }
  return true;
}

function renderWorkspaceOptions() {
  const choices = workspaceChoices(state.threads, currentHost()?.defaultCwd, state.workspace);
  elements.workspaceOptions.replaceChildren();
  for (const workspace of choices) {
    const option = document.createElement('option');
    option.value = workspace;
    elements.workspaceOptions.append(option);
  }
  if (elements.workspaceDialog.open) renderWorkspacePicker();
}

function renderWorkspacePicker() {
  const query = elements.workspaceSearch.value.trim().toLowerCase();
  const choices = workspaceChoices(state.threads, currentHost()?.defaultCwd, state.workspace)
    .filter((workspace) => workspace.toLowerCase().includes(query));
  const counts = new Map();
  for (const thread of state.threads) {
    const cwd = normalizeWorkspace(thread.cwd);
    counts.set(cwd, (counts.get(cwd) || 0) + 1);
  }
  elements.workspaceResultCount.textContent = `${choices.length} folder${choices.length === 1 ? '' : 's'}`;
  elements.workspaceList.replaceChildren();
  for (const workspace of choices) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'workspace-chip';
    button.classList.toggle('selected', workspace === state.workspace);
    button.textContent = workspace;
    const count = document.createElement('span');
    count.className = 'muted small';
    const total = counts.get(workspace) || 0;
    count.textContent = `${total} session${total === 1 ? '' : 's'}`;
    button.append(count);
    button.title = workspace;
    button.addEventListener('click', () => {
      elements.workspaceDialog.close();
      switchWorkspace(workspace);
    });
    elements.workspaceList.append(button);
  }
}

function renderModelBadge() {
  const modelId = currentModelId();
  const model = state.models.find((candidate) => candidate.model === modelId || candidate.id === modelId);
  const modelName = model?.displayName || modelId || 'daemon default';
  const effort = state.effortOverride || state.runtime?.reasoningEffort;
  elements.modelBadge.textContent = effort ? `${modelName} · ${effort}` : modelName;
  elements.modelBadge.title = state.modelOverride
    ? 'Current thread model override'
    : 'Current daemon or thread model';
}

function renderHosts() {
  elements.hostSelect.replaceChildren();
  for (const host of state.hosts) {
    const option = document.createElement('option');
    option.value = host.id;
    option.textContent = host.label;
    elements.hostSelect.append(option);
  }
  if (state.hostId && !currentHost()) {
    const option = document.createElement('option');
    option.value = state.hostId;
    option.textContent = `${state.hostId} (unavailable)`;
    elements.hostSelect.append(option);
  }
}

function renderHostStatus() {
  const host = currentHost();
  const connected = host?.status?.initialized;
  elements.hostDot.dataset.state = connected ? 'online' : 'offline';
  elements.manageDot.dataset.state = connected ? 'online' : 'offline';
  elements.hostStatus.textContent = !host ? 'Selected machine unavailable; waiting for reconnect.' : connected
    ? 'App Server connected'
    : host?.status?.state === 'connecting'
      ? 'Connecting to App Server…'
      : 'App Server offline; retrying…';
}

function threadLabel(thread) {
  return String(thread.name || thread.preview || 'Untitled session').replace(/\s+/g, ' ').trim();
}

let sessionDialogContext = null;
const sessionPathCompletion = new PathCompletion({
  input: elements.sessionPath,
  list: document.querySelector('#sessionPathOptions'),
  popup: document.querySelector('#sessionPathPopup'),
  status: document.querySelector('#sessionPathStatus'),
  getHost: () => elements.sessionDialog.open && sessionDialogContext?.hostId === state.hostId ? state.hostId : null,
  readDirectory: (hostId, path) => rpc('fs/readDirectory', { path }, { hostId }),
});
elements.sessionDialog.addEventListener('close', () => sessionPathCompletion.reset());

function openSessionSettings(newSession = false) {
  if (state.submitting || state.creatingThread) {
    showNotice('Wait for the current send or session creation to finish.', 'error');
    return;
  }
  sessionDialogContext = { hostId: state.hostId, threadId: state.thread?.id || null, newSession };
  const existing = !newSession && state.thread;
  elements.sessionDialogTitle.textContent = existing ? threadLabel(state.thread) : 'New session';
  elements.sessionDialogHost.textContent = currentHost()?.label || state.hostId || 'No machine selected';
  elements.sessionIdentity.hidden = !existing;
  elements.sessionId.textContent = existing ? state.thread.id : '';
  elements.sessionIdStatus.textContent = '';
  elements.sessionPath.value = existing ? state.thread.cwd || '' : state.workspace || state.thread?.cwd || currentHost()?.defaultCwd || '';
  elements.sessionPathHelp.textContent = existing
    ? 'Adds a directory-change request to your draft. Send it to ask Codex to cd and verify the folder. This does not move files or change the workspace filter.'
    : 'Starting folder on this machine. Leave empty to use the daemon’s default. No prompt is sent when creating the session.';
  elements.applySessionPath.textContent = existing ? 'Ask Codex to change directory' : 'Create session';
  elements.applySessionPath.disabled = Boolean(existing && state.openingThreadId);
  elements.sessionActions.hidden = !existing;
  elements.sessionDialogError.hidden = true;
  renderArchiveButton();
  elements.sessionDialog.showModal();
  sessionPathCompletion.reset();
  document.querySelector('#closeSessionDialog').focus();
}

async function applySessionPath() {
  const context = sessionDialogContext;
  if (!context || elements.applySessionPath.disabled) return;
  elements.sessionDialogError.hidden = true;
  if (context.hostId !== state.hostId || context.threadId !== (state.thread?.id || null)) {
    elements.sessionDialogError.textContent = 'The selected session changed. Close this menu and open it again.';
    elements.sessionDialogError.hidden = false;
    return;
  }
  const cwd = elements.sessionPath.value.trim();
  if (cwd && !cwd.startsWith('/')) {
    elements.sessionDialogError.textContent = 'Use an absolute path on this machine, for example /home/user/project, not ~ or $HOME.';
    elements.sessionDialogError.hidden = false;
    return;
  }
  if (!context.newSession && state.thread) {
    if (!cwd) {
      elements.sessionDialogError.textContent = 'Enter the directory to ask Codex to use.';
      elements.sessionDialogError.hidden = false;
      return;
    }
    const request = `Please change the working directory to ${JSON.stringify(cwd)} for subsequent work. Try cd to that directory and verify with pwd. If it fails, report the error and keep the current directory. Do not move any files.`;
    elements.prompt.value = request + (elements.prompt.value ? `\n\n${elements.prompt.value}` : '');
    saveDraft();
    elements.sessionDialog.close();
    renderDraftStatus();
    elements.prompt.focus();
    return;
  }
  elements.applySessionPath.disabled = true;
  try {
    await createThread({ cwd });
    elements.sessionDialog.close();
  } catch (error) {
    elements.sessionDialogError.textContent = error.uncertain
      ? 'Creation could not be confirmed. Check the session list before trying again.' : userFacingError(error);
    elements.sessionDialogError.hidden = false;
  } finally {
    elements.applySessionPath.disabled = false;
  }
}

function workspaceName(workspace) {
  const normalized = normalizeWorkspace(workspace);
  if (!normalized || normalized === '/') return normalized || 'workspace';
  return normalized.split(/[\\/]/).filter(Boolean).at(-1) || normalized;
}

function renderArchiveButton() {
  updateSessionBookmarkButton();
  const thread = state.thread;
  const working = threadIsWorking(thread, state.activeTurnId);
  elements.archiveThread.hidden = !thread;
  elements.archiveThread.disabled = !thread || working || state.submitting || Boolean(state.openingThreadId)
    || state.archivePending.has(`${state.hostId}\n${thread?.id}`);
  elements.archiveThread.title = working ? 'Stop the running session before archiving' : 'Archive session';
  elements.archiveThread.setAttribute('aria-label', thread ? `Archive ${threadLabel(thread)}` : 'Archive session');
}

const savedSessionsKey = 'codex-panel-saved-sessions:v1';
const pendingBookmarks = new Set();
let sharedSavedSessions = null;
let savedSessionsMigration = null;

function readSavedSessions() {
  return sharedSavedSessions?.entries || [];
}

function applySavedSessions(snapshot, reset = false) {
  if (!snapshot || (!reset && sharedSavedSessions && snapshot.revision < sharedSavedSessions.revision)) return;
  sharedSavedSessions = snapshot;
  renderSavedSessions();
  updateSessionBookmarkButton();
}

async function migrateSavedSessions() {
  if (!sharedSavedSessions || savedSessionsMigration) return;
  try {
    const raw = localStorage.getItem(savedSessionsKey);
    if (!raw) return;
    const entries = JSON.parse(raw);
    savedSessionsMigration = rpc('panel/savedSessions', { action: 'import', entries });
    applySavedSessions(await savedSessionsMigration);
    if (localStorage.getItem(savedSessionsKey) === raw) localStorage.removeItem(savedSessionsKey);
  } catch (error) {
    showNotice(`Could not import saved sessions. The browser copy is kept; reload to retry. ${error.message}`, 'error');
  } finally {
    savedSessionsMigration = null;
  }
}

function sessionBookmarkEntry() {
  const context = sessionDialogContext;
  if (!context || context.newSession || !state.thread || context.hostId !== state.hostId
    || context.threadId !== state.thread.id) return null;
  return { hostId: context.hostId, id: context.threadId, title: threadLabel(state.thread), cwd: state.thread.cwd || '' };
}

function updateSessionBookmarkButton() {
  const entry = sessionBookmarkEntry();
  const saved = entry && readSavedSessions().some(item => item.hostId === entry.hostId && item.id === entry.id);
  elements.bookmarkThread.textContent = saved ? 'Remove from saved sessions' : 'Save session';
  elements.bookmarkThread.setAttribute('aria-pressed', String(Boolean(saved)));
  elements.bookmarkThread.disabled = !entry || !state.socketReady || !sharedSavedSessions
    || pendingBookmarks.has(JSON.stringify([entry.hostId, entry.id])) || (!saved && Boolean(state.openingThreadId));
}

elements.bookmarkThread.addEventListener('click', async () => {
  const entry = sessionBookmarkEntry();
  if (!entry || elements.bookmarkThread.disabled) return;
  const key = JSON.stringify([entry.hostId, entry.id]);
  const saved = readSavedSessions().some(item => item.hostId === entry.hostId && item.id === entry.id);
  const context = sessionDialogContext;
  const focused = document.activeElement === elements.bookmarkThread;
  pendingBookmarks.add(key);
  elements.sessionDialogError.hidden = true;
  updateSessionBookmarkButton();
  try {
    applySavedSessions(await rpc('panel/savedSessions', { action: saved ? 'remove' : 'add', entries: [entry] }));
  } catch (error) {
    const message = `Could not update saved sessions. ${error.message}`;
    if (context === sessionDialogContext && elements.sessionDialog.open) {
      elements.sessionDialogError.textContent = message;
      elements.sessionDialogError.hidden = false;
    } else {
      showNotice(message, 'error');
    }
  } finally {
    pendingBookmarks.delete(key);
    updateSessionBookmarkButton();
    if (focused && context === sessionDialogContext && elements.sessionDialog.open
      && document.activeElement === document.body && !elements.bookmarkThread.disabled) {
      elements.bookmarkThread.focus({ preventScroll: true });
    }
  }
});

function renderSavedSessions() {
  const entries = readSavedSessions();
  document.querySelector('#savedSessionCount').textContent = entries.length;
  const list = document.querySelector('#savedSessionList');
  list.replaceChildren();
  if (!entries.length) {
    const hint = document.createElement('p');
    hint.className = 'muted small';
    hint.textContent = 'Open a session’s title menu to save it here. Shared across your devices.';
    list.append(hint);
  }
  for (const entry of entries) {
    const link = document.createElement('a');
    link.className = 'thread-row saved-session-row';
    link.href = panelRouteHref({ hostId: entry.hostId, workspace: entry.cwd, threadId: entry.id }, location.pathname);
    if (entry.hostId === state.hostId && entry.id === state.thread?.id) link.setAttribute('aria-current', 'page');
    const title = document.createElement('span');
    title.className = 'thread-row-title'; title.textContent = entry.title;
    const meta = document.createElement('span');
    meta.className = 'thread-row-meta';
    meta.textContent = `${state.hosts.find(host => host.id === entry.hostId)?.label || entry.hostId} · ${workspaceName(entry.cwd)}`;
    meta.title = entry.cwd;
    link.append(title, meta);
    link.addEventListener('click', event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (state.submitting) {
        showNotice('Wait for the current message to finish sending before switching sessions.', 'error');
        return;
      }
      if (!state.hosts.some(host => host.id === entry.hostId)) {
        showNotice('This saved session’s machine is not available. The bookmark is still saved.', 'error');
        return;
      }
      state.showArchived = false;
      elements.showArchived.checked = false;
      selectHost(entry.hostId, { targetWorkspace: entry.cwd, targetThreadId: entry.id, explicitRoute: true, navigate: true });
    });
    list.append(link);
  }
}

window.addEventListener('storage', event => {
  if (event.key === savedSessionsKey && event.newValue) migrateSavedSessions();
});

function renderThreads() {
  renderArchiveButton();
  renderSavedSessions();
  document.querySelector('#clearThreadSearch').hidden = !elements.threadSearch.value;
  const query = elements.threadSearch.value.trim().toLowerCase();
  const threads = filterThreads(state.threads, state.workspace, query);
  const workspaceThreads = filterThreads(state.threads, state.workspace);
  elements.workspaceStatus.textContent = state.workspace
    ? `${workspaceThreads.length} session${workspaceThreads.length === 1 ? '' : 's'} in this workspace`
    : `${workspaceThreads.length} sessions on this machine`;
  elements.threadScope.textContent = state.workspace ? 'current workspace' : 'all workspaces';

  elements.threadList.replaceChildren();
  if (threads.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted small list-empty';
    empty.textContent = query ? 'No sessions match this search.'
      : state.showArchived ? 'No archived sessions here.'
      : state.workspace ? 'No sessions in this workspace.' : 'No sessions on this host yet.';
    elements.threadList.append(empty);
    return;
  }

  for (const thread of threads) {
    const link = document.createElement(state.showArchived ? 'span' : 'a');
    link.className = 'thread-row';
    if (!state.showArchived) link.href = panelRouteHref({
      hostId: state.hostId,
      workspace: state.workspace ? thread.cwd || state.workspace : '',
      threadId: thread.id,
    }, location.pathname);
    if (thread.id === state.thread?.id) {
      link.classList.add('selected');
      link.setAttribute('aria-current', 'page');
    }

    const title = document.createElement('span');
    title.className = 'thread-row-title';
    title.textContent = threadLabel(thread);
    const heading = document.createElement('span');
    heading.className = 'thread-row-heading';
    heading.append(title);
    const { activity, attention } = sessionIndicators(thread.status, sessionAttention.get(state.hostId, thread.id)?.unread,
      state.socketReady && currentHost()?.status?.connected && currentHost()?.status?.initialized);
    if (!state.showArchived && (activity || attention)) {
      const indicators = document.createElement('span');
      indicators.className = 'thread-indicators';
      if (activity) {
        const badge = document.createElement('span');
        badge.className = 'thread-activity';
        badge.dataset.state = activity.toLowerCase();
        badge.textContent = activity;
        badge.title = activity === 'Unknown' ? 'Host disconnected; activity is unknown' : `Daemon status: ${activity.toLowerCase()}`;
        indicators.append(badge);
      }
      if (attention) {
        const badge = document.createElement('span');
        badge.className = 'thread-unread';
        badge.textContent = activity ? '●' : attention;
        badge.title = `${attention} — not yet viewed in this tab`;
        badge.setAttribute('aria-label', `${attention}, unread in this tab`);
        indicators.append(badge);
      }
      heading.append(indicators);
    }
    const meta = document.createElement('span');
    meta.className = 'thread-row-meta';
    const workspace = document.createElement('span');
    workspace.className = 'thread-row-workspace';
    workspace.textContent = workspaceName(thread.cwd);
    workspace.title = thread.cwd || '';
    const time = document.createElement('span');
    time.className = 'thread-row-time';
    time.textContent = formatRelativeDate(threadActivityDate(thread));
    meta.append(workspace, time);
    link.append(heading, meta);
    link.addEventListener('click', (event) => {
      if (state.showArchived) return;
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      openThread(thread.id, { navigate: true }).catch(() => {});
    });
    if (state.showArchived) {
      const row = document.createElement('div');
      row.className = 'thread-entry';
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.className = 'thread-restore';
      restore.setAttribute('aria-label', `Restore ${threadLabel(thread)}`);
      restore.title = 'Restore session';
      restore.disabled = state.submitting || Boolean(state.openingThreadId)
        || state.archivePending.has(`${state.hostId}\n${thread.id}`);
      restore.textContent = 'Restore';
      restore.addEventListener('click', () => archiveThread(thread, false));
      row.append(link, restore);
      elements.threadList.append(row);
    } else {
      elements.threadList.append(link);
    }
  }
}

function renderThread() {
  renderServerRequests();
  const thread = state.thread;
  const opening = Boolean(state.openingThreadId);
  const detailStates = currentDetailStates();
  updateDocumentTitle();
  elements.renameThread.disabled = !thread || opening || state.renaming;
  elements.interrupt.disabled = !state.activeTurnId;
  elements.send.disabled = state.submitting || opening || state.imageBusy;
  elements.attachImage.disabled = state.submitting || opening || state.imageBusy;
  elements.send.textContent = state.activeTurnId ? 'Steer' : 'Send';
  renderSessionStatus();

  if (!thread) {
    if (state.scrollRestoreFrame) cancelAnimationFrame(state.scrollRestoreFrame);
    state.scrollRestoreFrame = null;
    state.scrollRestore = null;
    state.renderedThreadId = null;
    elements.threadTitle.textContent = 'Choose or start a thread';
    elements.threadMeta.textContent = state.workspace
      ? `New threads will use ${state.workspace}`
      : 'Choose a workspace folder first.';
    elements.conversation.replaceChildren(emptyState());
    elements.conversation.scrollTop = 0;
    return;
  }

  elements.threadTitle.textContent = thread.name || thread.preview ? threadLabel(thread) : opening ? 'Loading session…' : threadLabel(thread);
  const runtimeBits = [thread.cwd];
  if (currentModelId()) runtimeBits.push(currentModelId());
  if (state.effortOverride || state.runtime?.reasoningEffort) {
    runtimeBits.push(state.effortOverride || state.runtime.reasoningEffort);
  }
  elements.threadMeta.textContent = runtimeBits.filter(Boolean).join(' · ');

  const scrollState = state.scrollRestore?.threadId === thread.id
    ? state.scrollRestore.value
    : state.renderedThreadId === thread.id
      ? currentScrollState()
      : readScrollState(thread.id);
  state.scrollRestore = { threadId: thread.id, value: scrollState };
  const diagrams = collectDiagrams(elements.conversation);
  elements.conversation.replaceChildren();
  if (opening && !thread.turns?.length) {
    const loading = emptyState();
    loading.querySelector('h2').textContent = 'Loading recent messages…';
    loading.querySelector('p').textContent = 'The composer will be ready when this session is fully selected.';
    elements.conversation.append(loading);
    return;
  }
  if (state.olderHistoryHidden) {
    const historyNote = document.createElement('div');
    historyNote.className = 'history-note';
    historyNote.textContent = `Earlier history is hidden. Showing the latest ${recentTurnLimit} turns.`;
    elements.conversation.append(historyNote);
  }
  const optimisticMessages = state.optimisticUserMessages.filter((message) => (
    message.hostId === state.hostId && message.threadId === thread.id
  ));
  const activityEntries = (thread.turns || []).flatMap((turn) => (
    (turn.items || []).map((item, index) => ({ turn, item, index })).filter(({ item }) => isActivityItem(item))
  ));
  const individuallyRenderedActivity = new Set(activityEntries.slice(-10).map(({ turn, item, index }) => (
    itemRenderKey(turn.id, item, index)
  )));
  const compactedActivity = activityEntries.filter(({ turn, item, index }) => (
    !individuallyRenderedActivity.has(itemRenderKey(turn.id, item, index))
  ));
  let renderedCompactedActivity = false;
  for (const turn of thread.turns || []) {
    for (const [index, item] of (turn.items || []).entries()) {
      const renderKey = itemRenderKey(turn.id, item, index);
      if (isActivityItem(item) && !individuallyRenderedActivity.has(renderKey)) {
        if (!renderedCompactedActivity) {
          const compactKey = `${state.hostId}\n${thread.id}\npanel-compacted-activity`;
          elements.conversation.append(renderItem({
            id: 'panel-compacted-activity',
            type: 'panelActivitySummary',
            items: compactedActivity.map((entry) => entry.item),
          }, compactKey, detailStates.get(compactKey)));
          renderedCompactedActivity = true;
        }
        continue;
      }
      elements.conversation.append(renderItem(item, renderKey, detailStates.get(renderKey), diagrams));
    }
  }
  for (const message of optimisticMessages) {
    elements.conversation.append(renderItem({
      type: 'userMessage',
      content: message.input || [{ type: 'text', text: message.text }],
      optimistic: true,
      optimisticLabel: optimisticUserMessageLabel(message),
    }, itemRenderKey(message.turnId || 'pending', { id: message.id, type: 'userMessage' }, 0)));
  }
  if (!(thread.turns || []).some((turn) => turn.items?.length) && optimisticMessages.length === 0) {
    const empty = emptyState();
    empty.querySelector('h2').textContent = 'New thread';
    empty.querySelector('p').textContent = 'Write a message below. Codex will use the daemon defaults.';
    elements.conversation.append(empty);
  }
  state.renderedThreadId = thread.id;
  if (state.scrollRestoreFrame) cancelAnimationFrame(state.scrollRestoreFrame);
  state.scrollRestoreFrame = requestAnimationFrame(() => {
    if (state.thread?.id !== thread.id || state.scrollRestore?.threadId !== thread.id) return;
    const restore = state.scrollRestore.value;
    restoreConversationScroll(restore);
    state.scrollRestore = null;
    state.scrollRestoreFrame = null;
    saveScrollState();
    scheduleReadCurrentSession();
  });
}

function renderSessionStatus() {
  renderArchiveButton();
  const working = threadIsWorking(state.thread, state.activeTurnId);
  const waiting = state.thread?.status?.activeFlags?.includes('waitingOnUserInput');
  elements.sessionStatus.hidden = !state.thread;
  elements.sessionStatus.dataset.state = working ? 'working' : 'idle';
  elements.sessionStatus.lastChild.textContent = state.openingThreadId ? 'Connecting…' : waiting ? 'Waiting for your answer' : working ? 'Working' : 'Idle';
}

function restoreConversationScroll(restore) {
  if (restore.nearBottom) {
    elements.conversation.scrollTop = elements.conversation.scrollHeight;
    return;
  }
  elements.conversation.scrollTop = restore.top;
  const anchor = [...elements.conversation.querySelectorAll('.item[data-render-key]')]
    .find((item) => item.dataset.renderKey === restore.anchorKey);
  if (!anchor || !Number.isFinite(restore.anchorOffset)) return;
  const currentOffset = anchor.getBoundingClientRect().top - elements.conversation.getBoundingClientRect().top;
  elements.conversation.scrollTop += currentOffset - restore.anchorOffset;
}

function currentDetailStates() {
  const states = new Map();
  for (const details of elements.conversation.querySelectorAll('.item[data-render-key] > .tool-details')) {
    states.set(details.parentElement.dataset.renderKey, details.open);
  }
  return states;
}

function itemRenderKey(turnId, item, index) {
  return `${state.hostId}\n${state.thread?.id}\n${turnId}\n${item.id || `${item.type || 'item'}-${index}`}`;
}

function emptyState() {
  const wrapper = document.createElement('div');
  wrapper.className = 'empty-state';
  const mark = document.createElement('span');
  mark.className = 'empty-mark';
  mark.setAttribute('aria-hidden', 'true');
  mark.textContent = 'C';
  const title = document.createElement('h2');
  title.textContent = 'What do you want to build?';
  const text = document.createElement('p');
  text.textContent = 'Continue a session from the left, or start a new one in the current workspace.';
  wrapper.append(mark, title, text);
  return wrapper;
}

function renderItem(item, renderKey, detailOpen, diagrams) {
  const article = document.createElement('article');
  article.className = `item item-${item.type || 'unknown'}`;
  if (renderKey) article.dataset.renderKey = renderKey;

  if (item.type === 'userMessage') {
    article.append(textBlock(item.optimisticLabel || (item.optimistic ? 'You · sending' : 'You'), userInputText(item.content)));
    for (const entry of item.content || []) {
      if (isImageStorageNote(entry)) {
        article.append(detailBlock('Temporary image storage · note sent to Codex', entry.text, detailOpen));
        continue;
      }
      if (entry.panelImage) article.append(imageBlock(entry.panelImage, 'Attached image'));
      else if (entry.type === 'image' && /^data:image\/(png|jpeg|webp|gif);base64,/i.test(entry.url || '')) {
        const image = document.createElement('img');
        image.className = 'sent-image';
        image.alt = 'Attached image';
        image.src = entry.url;
        article.append(image);
      }
    }
  } else if (item.type === 'agentMessage') {
    article.append(textBlock('Codex', item.text || '…', renderKey, diagrams));
  } else if (item.type === 'panelActivitySummary') {
    const lines = item.items.map((entry) => {
      const preview = activityPreview(entry, 1);
      return preview ? `${activityLabel(entry)} — ${preview}` : activityLabel(entry);
    });
    article.append(detailBlock(`${item.items.length} earlier activity steps`, lines.join('\n'), detailOpen, lines.slice(-3).join('\n')));
  } else if (item.type === 'reasoning') {
    article.append(detailBlock(activityLabel(item), activityDetailText(item, 'Thinking…'), detailOpen, activityPreview(item), () => loadActivityDetail(item)));
  } else if (item.type === 'plan') {
    article.append(detailBlock(activityLabel(item), activityDetailText(item, item.text || 'Plan updated'), detailOpen, activityPreview(item), () => loadActivityDetail(item)));
  } else if (item.type === 'commandExecution') {
    const body = `$ ${item.command || ''}\n${item.aggregatedOutput || ''}`.trim();
    article.append(detailBlock(activityLabel(item), activityDetailText(item, body || 'Starting…'), detailOpen, activityPreview(item), () => loadActivityDetail(item)));
  } else if (item.type === 'fileChange') {
    article.append(detailBlock(activityLabel(item), activityDetailText(item, JSON.stringify(item.changes || [], null, 2)), detailOpen, activityPreview(item), () => loadActivityDetail(item)));
  } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall' || item.type === 'collabAgentToolCall') {
    article.append(detailBlock(activityLabel(item), activityDetailText(item, JSON.stringify(item, null, 2)), detailOpen, activityPreview(item), () => loadActivityDetail(item)));
  } else if (item.type === 'webSearch') {
    article.append(detailBlock(activityLabel(item), activityDetailText(item, JSON.stringify(item, null, 2)), detailOpen, activityPreview(item), () => loadActivityDetail(item)));
  } else if ((item.type === 'imageView' || item.type === 'imageGeneration') && item.panelImage) {
    article.append(imageBlock(item.panelImage));
  } else if (item.type === 'contextCompaction') {
    article.append(detailBlock('Context compacted', 'Codex compacted the thread context.', detailOpen));
  } else {
    article.append(detailBlock(item.type || 'New App Server item', JSON.stringify(item, null, 2), detailOpen));
  }
  return article;
}

function textBlock(label, text, renderKey, diagrams) {
  const wrapper = document.createElement('div');
  const heading = document.createElement('div');
  heading.className = 'item-label';
  heading.textContent = label;
  const body = document.createElement('div');
  body.className = 'item-text';
  body.innerHTML = DOMPurify.sanitize(marked.parse(stripTerminalControls(text), {
    breaks: true,
    gfm: true,
    renderer: markdownRenderer,
  }));
  bindFileCopies(body);
  if (renderKey) bindDiagrams(body, renderKey, diagrams);
  for (const link of body.querySelectorAll('a[href]')) {
    if (link.getAttribute('href').startsWith('/api/images/')) {
      link.classList.add('local-image-link');
      link.addEventListener('click', (event) => {
        event.preventDefault();
        openLinkedImage(link.textContent || 'image', link.getAttribute('href'));
      });
      continue;
    }
    try {
      const url = new URL(link.getAttribute('href'), location.href);
      if (['http:', 'https:'].includes(url.protocol) && url.origin !== location.origin) {
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      }
    } catch {
      // Leave malformed links alone; Markdown has already been sanitized.
    }
  }
  wrapper.append(heading, body);
  return wrapper;
}

function imageBlock(image, heading = 'Codex image') {
  const wrapper = document.createElement('div');
  wrapper.className = 'agent-image';
  const label = document.createElement('div');
  label.className = 'item-label';
  label.textContent = heading;
  const body = document.createElement('div');
  body.className = 'agent-image-body';
  wrapper.append(label, body);

  if (!state.loadedImages.has(image.id)) {
    const load = document.createElement('button');
    load.type = 'button';
    load.className = 'agent-image-load';
    const name = document.createElement('strong');
    name.textContent = image.alt || image.name || 'Image';
    const detail = document.createElement('span');
    detail.textContent = `${image.name || 'image'} · not loaded · tap to view`;
    load.append(name, detail);
    load.addEventListener('click', () => {
      state.loadedImages.add(image.id);
      renderThread();
    });
    body.append(load);
    return wrapper;
  }

  const element = document.createElement('img');
  element.src = `/api/images/${encodeURIComponent(image.id)}`;
  element.alt = image.alt || image.name || 'Image from Codex';
  const detail = document.createElement('div');
  detail.className = 'agent-image-meta';
  detail.textContent = `${image.name || 'image'} · loading…`;
  element.addEventListener('load', () => {
    detail.textContent = `${image.name || 'image'} · ${element.naturalWidth} × ${element.naturalHeight}`;
  });
  element.addEventListener('error', () => {
    state.loadedImages.delete(image.id);
    detail.textContent = `${image.name || 'image'} · could not load`;
    panelFetch(`/api/images/${encodeURIComponent(image.id)}`, { method: 'GET' }).then(async (response) => {
      if (!response.ok) detail.textContent = `${image.name || 'image'} · ${await response.text()}`;
      else await response.body?.cancel();
    }).catch(() => {});
  });
  element.addEventListener('click', () => openImageDialog(image, element));
  body.append(element, detail);
  return wrapper;
}

function openImageDialog(image, source) {
  elements.expandedImage.onload = null;
  elements.expandedImage.onerror = null;
  elements.expandedImage.src = source.src;
  elements.expandedImage.alt = source.alt;
  elements.imageDialogCaption.textContent = `${image.name || 'image'} · ${source.naturalWidth} × ${source.naturalHeight}`;
  elements.imageDialog.showModal();
}

function openLinkedImage(name, source) {
  elements.expandedImage.alt = name;
  elements.imageDialogCaption.textContent = `${name} · loading…`;
  elements.expandedImage.onload = () => {
    elements.imageDialogCaption.textContent = `${name} · ${elements.expandedImage.naturalWidth} × ${elements.expandedImage.naturalHeight}`;
  };
  elements.expandedImage.onerror = () => {
    elements.imageDialogCaption.textContent = `${name} · could not load`;
  };
  elements.expandedImage.src = source;
  elements.imageDialog.showModal();
}

function stripTerminalControls(value) {
  return String(value || '')
    .replace(/[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function activityDetailText(item, fallback) {
  return item.panelDetailAvailable && !item.panelDetailLoaded ? 'Open to load full activity.' : fallback;
}

async function loadActivityDetail(item) {
  if (!item.panelDetailAvailable || item.panelDetailLoaded || item.panelDetailLoading) return;
  const reference = item.panelActivityRef;
  if (!reference) return;
  item.panelDetailLoading = true;
  try {
    const result = await rpc('panel/activity/read', reference);
    upsertItem(reference.turnId, result.item);
    updateRenderedItem(reference.turnId, reference.itemId);
  } catch (error) {
    showNotice(error.message, 'error');
  } finally {
    item.panelDetailLoading = false;
  }
}

function detailBlock(label, text, open = false, previewText = '', onOpen = null) {
  const details = document.createElement('details');
  details.className = 'tool-details';
  details.open = open;
  const summary = document.createElement('summary');
  const heading = document.createElement('span');
  heading.className = 'tool-summary-label';
  heading.textContent = label;
  summary.append(heading);
  if (previewText) {
    const preview = document.createElement('span');
    preview.className = 'tool-preview';
    preview.textContent = previewText;
    summary.append(preview);
  }
  const pre = document.createElement('pre');
  pre.textContent = text;
  details.append(summary, pre);
  if (onOpen) {
    details.addEventListener('toggle', () => {
      if (details.open) onOpen();
    });
  }
  return details;
}

function userInputText(content = []) {
  return content.filter((entry) => !isImageStorageNote(entry)).map((entry) => {
    if (entry.type === 'text') return entry.text;
    if (entry.type === 'image' || entry.type === 'localImage') return '[Attached image]';
    if (entry.type === 'skill') return `[$${entry.name}]`;
    return `[${entry.type}]`;
  }).join('\n');
}

function isImageStorageNote(entry) {
  return entry.type === 'text' && entry.text?.startsWith('[Panel image storage: ') && entry.text.endsWith(']');
}

function requestKey(hostId, requestId) {
  return `${hostId}:${String(requestId)}`;
}

function renderServerRequests() {
  const existing = new Map([...elements.requests.children].map((card) => [card.dataset.requestKey, card]));
  const cards = [];
  const hostId = state.hostId, threadId = state.thread?.id;
  for (const request of state.pendingServerRequests.values()) {
    if (request.hostId !== hostId || request.params.threadId !== threadId) continue;
    const key = `native:${hostId}:${threadId}:${request.id}`;
    const card = existing.get(key) || renderServerRequest(request);
    card.dataset.requestKey = key;
    cards.push(card);
  }
  for (const turn of state.thread?.turns || []) {
    for (const item of turn.items || []) {
      const questions = asyncQuestions(item);
      if (!questions.length) continue;
      const key = `async:${hostId}:${threadId}:${item.id}`;
      if (isQuestionDismissed(key, questions)) continue;
      const answered = readQuestionDraft(key).status === 'answered' || state.thread.turns.some((entry) =>
        entry.items?.some((message) => message.type === 'userMessage' && message.clientId === questionClientId(item)));
      if (answered) continue;
      const card = existing.get(key) || questionForm({ key, title: 'Codex has a question', questions,
        onSubmit: (answers) => answerAsyncQuestion({ hostId, threadId, item, questions, answers }) });
      card.dataset.requestKey = key;
      cards.push(card);
    }
  }
  // Keep existing forms in place: unrelated streamed updates must not reset
  // selections, typed answers, focus, or the question viewport.
  const wanted = new Set(cards);
  for (const card of [...elements.requests.children]) if (!wanted.has(card)) card.remove();
  cards.forEach((card, index) => {
    if (elements.requests.children[index] !== card) elements.requests.insertBefore(card, elements.requests.children[index] || null);
  });
}

elements.requests.addEventListener('question-state-changed', renderServerRequests);
window.addEventListener('storage', (event) => {
  if (event.key === null || event.key.startsWith('codex-panel-question-ignored:')) {
    refreshIgnoredQuestions(elements.requests);
    renderServerRequests();
  }
});

async function answerAsyncQuestion({ hostId, threadId, item, questions, answers }) {
  if (state.submitting || state.openingThreadId) throw new Error('Wait for the current send or session load to finish.');
  if (state.hostId !== hostId || state.thread?.id !== threadId) throw new Error('Open the question’s session before answering.');
  const text = questionReply(questions, answers);
  const input = [{ type: 'text', text, text_elements: [] }];
  const submission = { id: crypto.randomUUID(), hostId, threadId, text, input,
    method: state.activeTurnId ? 'turn/steer' : 'turn/start', expectedTurnId: state.activeTurnId,
    knownUserItemIds: currentUserItemIds() };
  state.submitting = true;
  addOptimisticUserMessage(submission);
  renderThread();
  try {
    const params = { threadId, input, clientUserMessageId: questionClientId(item) };
    if (submission.expectedTurnId) params.expectedTurnId = submission.expectedTurnId;
    const result = await rpc(submission.method, params, { hostId, operationId: `${submission.id}:question` });
    if (submission.method === 'turn/steer') markOptimisticUserMessageAccepted(submission.id, result.panelSteer);
    else { state.activeTurnId = result.turn.id; upsertTurn(result.turn); }
  } catch (error) {
    if (error.uncertain) setOptimisticUserMessageStatus(submission.id, 'unknown');
    else removeOptimisticUserMessage(submission.id);
    throw error;
  } finally {
    state.submitting = false;
    // This path never edits the composer or its stashed images/text.
    renderThread();
    renderDraftStatus();
  }
}

function renderServerRequest(request) {
  if (request.method === 'item/tool/requestUserInput') {
    return questionForm({
      key: `native:${request.hostId}:${request.params.threadId}:${request.params.itemId || request.id}`,
      native: true,
      turnId: request.params.turnId,
      onDismiss: () => rpc('panel/question/dismiss', {
        threadId: request.params.threadId, requestId: request.id,
      }, { hostId: request.hostId }),
      title: 'Codex has a question', questions: request.params.questions || [],
      onSubmit: (answers) => rpc('panel/question/answer', {
        threadId: request.params.threadId, requestId: request.id, answers,
      }, { hostId: request.hostId }),
    });
  }
  const card = document.createElement('form');
  card.className = 'request-card';
  const title = document.createElement('strong');
  title.textContent = requestTitle(request.method);
  card.append(title);

  const pre = document.createElement('pre');
  pre.textContent = approvalDescription(request);
  card.append(pre);

  const actions = document.createElement('div');
  actions.className = 'button-row';

  if (request.method === 'item/commandExecution/requestApproval' || request.method === 'item/fileChange/requestApproval') {
    actions.append(
      actionButton('Approve once', () => respondToServerRequest(request, { decision: 'accept' }), 'primary'),
      actionButton('For session', () => respondToServerRequest(request, { decision: 'acceptForSession' }), 'secondary'),
      actionButton('Decline', () => respondToServerRequest(request, { decision: 'decline' }), 'danger'),
    );
  } else if (request.method === 'mcpServer/elicitation/request') {
    actions.append(actionButton('Decline', () => respondToServerRequest(request, { action: 'decline', content: null, _meta: null }), 'danger'));
  } else {
    actions.append(actionButton('Reject', () => rejectServerRequest(request), 'danger'));
  }
  card.append(actions);
  return card;
}

function actionButton(label, action, kind) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = kind;
  button.textContent = label;
  button.addEventListener('click', action);
  return button;
}

function requestTitle(method) {
  if (method.includes('commandExecution')) return 'Command approval';
  if (method.includes('fileChange')) return 'File change approval';
  if (method.includes('requestUserInput')) return 'Codex has a question';
  if (method.includes('permissions')) return 'Permission request';
  if (method.includes('elicitation')) return 'Tool input request';
  return method;
}

function approvalDescription(request) {
  const params = request.params || {};
  return [params.reason, params.command, params.cwd].filter(Boolean).join('\n') || JSON.stringify(params, null, 2);
}

function respondToServerRequest(request, result) {
  try {
    sendSocket({
      type: 'server/respond',
      hostId: request.hostId,
      serverRequestId: request.id,
      result,
    });
  } catch (error) {
    showNotice(error.message, 'error');
  }
}

function rejectServerRequest(request) {
  try {
    sendSocket({
      type: 'server/reject',
      hostId: request.hostId,
      serverRequestId: request.id,
      message: 'Rejected in Codex Panel',
    });
  } catch (error) {
    showNotice(error.message, 'error');
  }
}

let noticeTimer;
function clearNotice() {
  clearTimeout(noticeTimer);
  elements.notice.hidden = true;
  elements.notice.textContent = '';
}

function userFacingError(error) {
  const message = error?.message || String(error);
  if (/already has an active writer|thread-store conflict/i.test(message)) {
    return 'This session is currently active in another App Server process. Live access requires both clients to use the same managed daemon.';
  }
  return message;
}

function showNotice(message, kind = 'info') {
  clearTimeout(noticeTimer);
  elements.notice.hidden = false;
  elements.notice.dataset.kind = kind;
  elements.notice.textContent = message;
  noticeTimer = setTimeout(() => {
    elements.notice.hidden = true;
  }, kind === 'error' ? 9000 : 5000);
}

function formatRelativeDate(date) {
  if (Number.isNaN(date.getTime())) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return 'now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d`;
  return date.toLocaleDateString();
}

function threadActivityDate(thread) {
  const value = thread.recencyAt || thread.updatedAt || thread.createdAt;
  if (typeof value === 'number') return new Date(value > 1e12 ? value : value * 1000);
  return new Date(value || 0);
}

elements.hostSelect.addEventListener('change', () => {
  if (state.submitting) {
    elements.hostSelect.value = state.hostId;
    showNotice('Wait for the message to finish sending before switching hosts.', 'error');
    return;
  }
  selectHost(elements.hostSelect.value, { restoreThread: true, navigate: true });
});
elements.newThread.addEventListener('click', () => {
  if (state.submitting) return;
  openSessionSettings(true);
});
elements.sessionSettings.addEventListener('click', () => openSessionSettings());
elements.sessionSettings.addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openSessionSettings(); }
});
document.querySelector('#closeSessionDialog').addEventListener('click', () => elements.sessionDialog.close());
elements.applySessionPath.addEventListener('click', applySessionPath);
document.querySelector('#copySessionId').addEventListener('click', async () => {
  const id = elements.sessionId.textContent;
  if (!id) return;
  let copied = false;
  try {
    await navigator.clipboard.writeText(id);
    copied = true;
  } catch {
    // Direct LAN HTTP may not provide the Clipboard API. Keep the ID selectable.
    if (elements.sessionId.textContent !== id || !elements.sessionDialog.open) return;
    const range = document.createRange();
    range.selectNodeContents(elements.sessionId);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    try { copied = document.execCommand('copy'); } catch { /* Manual copy remains available. */ }
  }
  if (elements.sessionId.textContent === id && elements.sessionDialog.open) {
    elements.sessionIdStatus.textContent = copied ? 'Session ID copied' : 'Could not copy. Select and copy the ID above.';
  }
});
document.querySelector('#browseWorkspaces').addEventListener('click', () => {
  elements.workspaceSearch.value = '';
  renderWorkspacePicker();
  elements.workspaceDialog.showModal();
  elements.workspaceSearch.focus();
});
document.querySelector('#closeWorkspaceDialog').addEventListener('click', () => elements.workspaceDialog.close());
for (const id of ['allWorkspaces', 'pickerAllWorkspaces']) {
  document.getElementById(id).addEventListener('click', () => {
    elements.workspaceDialog.close();
    switchWorkspace('');
  });
}
elements.workspaceSearch.addEventListener('input', renderWorkspacePicker);
elements.workspaceInput.addEventListener('change', () => switchWorkspace(elements.workspaceInput.value));
elements.workspaceInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    switchWorkspace(elements.workspaceInput.value);
  }
});
elements.refreshThreads.addEventListener('click', () => refreshThreads().catch((error) => showNotice(error.message, 'error')));
elements.showArchived.addEventListener('change', () => {
  state.showArchived = elements.showArchived.checked;
  state.threads = [];
  renderThreads();
  refreshThreads().catch((error) => showNotice(error.message, 'error'));
});
elements.threadSearch.addEventListener('input', renderThreads);
document.querySelector('#clearThreadSearch').addEventListener('click', () => {
  elements.threadSearch.value = '';
  renderThreads();
  elements.threadSearch.focus();
});
elements.interrupt.addEventListener('click', interruptTurn);
elements.renameThread.addEventListener('click', () => { elements.sessionDialog.close(); renameThread(); });
elements.archiveThread.addEventListener('click', () => { elements.sessionDialog.close(); archiveThread(state.thread, true); });
elements.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  submitPrompt();
});
elements.attachImage.addEventListener('click', () => elements.imageFiles.click());
elements.imageFiles.addEventListener('change', () => {
  addImages([...elements.imageFiles.files]);
  elements.imageFiles.value = '';
});
elements.prompt.addEventListener('paste', (event) => {
  const files = [...(event.clipboardData?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  addImages(files);
});
elements.composer.addEventListener('dragover', (event) => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  elements.composer.classList.add('dragging-images');
});
elements.composer.addEventListener('dragleave', (event) => {
  if (!elements.composer.contains(event.relatedTarget)) elements.composer.classList.remove('dragging-images');
});
elements.composer.addEventListener('drop', (event) => {
  event.preventDefault();
  elements.composer.classList.remove('dragging-images');
  elements.prompt.focus();
  addImages([...event.dataTransfer.files]);
});
elements.prompt.addEventListener('input', () => {
  saveDraft();
  updateSlashMenu();
});
elements.prompt.addEventListener('keydown', (event) => {
  if (!elements.slashMenu.hidden && state.slashItems.length > 0) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSlashSelection(state.slashSelection + 1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSlashSelection(state.slashSelection - 1);
      return;
    }
    if ((event.key === 'Enter' && !event.ctrlKey && !event.metaKey) || event.key === 'Tab') {
      event.preventDefault();
      chooseSlashItem(state.slashItems[state.slashSelection]);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      hideSlashMenu();
      return;
    }
  }
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    submitPrompt();
  }
});
function setSidebarOpen(open) {
  elements.sidebar.classList.toggle('open', open);
  elements.sidebarBackdrop.classList.toggle('open', open);
  if (!open) scheduleReadCurrentSession();
}

let readSessionFrame;
function scheduleReadCurrentSession() {
  if (readSessionFrame) return;
  readSessionFrame = requestAnimationFrame(() => {
    readSessionFrame = null;
    if (document.visibilityState !== 'visible' || !document.hasFocus() || state.openingThreadId || state.scrollRestore
      || !state.thread || state.renderedThreadId !== state.thread.id
      || (matchMedia('(max-width: 900px)').matches && elements.sidebar.classList.contains('open'))) return;
    const distance = elements.conversation.scrollHeight - elements.conversation.scrollTop - elements.conversation.clientHeight;
    if (distance > 32 || document.activeElement?.closest?.('.tool-details[open]')) return;
    if (sessionAttention.read(state.hostId, state.thread.id)) renderThreads();
  });
}

elements.openSidebar.addEventListener('click', () => setSidebarOpen(true));
elements.closeSidebar.addEventListener('click', () => setSidebarOpen(false));
elements.sidebarBackdrop.addEventListener('click', () => setSidebarOpen(false));
elements.closeImageDialog.addEventListener('click', () => elements.imageDialog.close());
elements.imageDialog.addEventListener('click', (event) => {
  if (event.target === elements.imageDialog) elements.imageDialog.close();
});

let scrollSaveTimer;
elements.conversation.addEventListener('scroll', () => {
  scheduleReadCurrentSession();
  clearTimeout(scrollSaveTimer);
  scrollSaveTimer = setTimeout(saveScrollState, 120);
}, { passive: true });
window.addEventListener('pagehide', persistCurrentContext);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') persistCurrentContext();
  else scheduleReadCurrentSession();
});
window.addEventListener('focus', scheduleReadCurrentSession);

// Refresh lightweight list metadata, not every session's history/subscription.
let refreshingIndicators = false;
setInterval(async () => {
  if (refreshingIndicators || document.visibilityState !== 'visible' || !state.socketReady || !currentHost()?.status?.initialized) return;
  refreshingIndicators = true;
  try { await refreshThreads(); } catch { /* Reconnect/manual refresh handles unavailable hosts. */ }
  finally { refreshingIndicators = false; }
}, 30000);

connectPanel();
