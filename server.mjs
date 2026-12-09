import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn as spawnPty } from 'node-pty';
import { WebSocketServer, WebSocket } from 'ws';
import { AppServerClient } from './lib/app-server-client.mjs';
import { CodexUpdateManager } from './lib/codex-update.mjs';
import { discoverSocketHosts, loadHosts } from './lib/hosts.mjs';
import { decodeImageSource, detectImageType, ImageRegistry } from './lib/image-registry.mjs';
import { RpcOperationCache } from './lib/rpc-operation-cache.mjs';
import { buildCodexArgs, terminalSize } from './lib/terminal-session.mjs';
import { ThreadSubscriptions } from './lib/thread-subscriptions.mjs';
import { ThreadHistoryOverlay } from './lib/thread-history-overlay.mjs';
import { UploadStore, CHUNK_BYTES, panelDisk } from './lib/uploads.mjs';
import { SavedSessions } from './lib/saved-sessions.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const listenHost = process.env.CODEX_PANEL_HOST || '127.0.0.1';
const listenPort = Number(process.env.CODEX_PANEL_PORT || 3014);
const hostsFile = process.env.CODEX_PANEL_HOSTS_FILE || path.join(root, 'config', 'hosts.json');
const socketHostsDirectory = process.env.CODEX_PANEL_HOSTS_DIR || `/run/user/${process.getuid?.() ?? userInfo().uid}/codex-hosts`;
const codexBinary = process.env.CODEX_PANEL_CODEX_BIN || '/usr/local/bin/codex';
const remoteTokenEnvName = 'CODEX_PANEL_REMOTE_TOKEN';
const codexUpdateManager = new CodexUpdateManager({ codexBinary });
const READ_RPC_TIMEOUT_MS = 15000;
const WRITE_RPC_TIMEOUT_MS = 30000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const uncertainMethods = new Set(['thread/start', 'thread/name/set', 'thread/archive', 'thread/unarchive', 'turn/start', 'turn/steer']);
const uncertainFailureCodes = new Set(['RPC_TIMEOUT', 'RPC_CONNECTION_CLOSED']);

const allowedMethods = new Set([
  'fs/readDirectory',
  'thread/list',
  'thread/loaded/list',
  'thread/read',
  'thread/turns/list',
  'thread/start',
  'thread/resume',
  'thread/unsubscribe',
  'thread/name/set',
  'thread/archive',
  'thread/unarchive',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
  'model/list',
  'permissionProfile/list',
  'config/read',
]);

const staticFiles = new Map([
  ['/', [path.join(root, 'public', 'index.html'), 'text/html; charset=utf-8']],
  ['/index.html', [path.join(root, 'public', 'index.html'), 'text/html; charset=utf-8']],
  ['/app.js', [path.join(root, 'public', 'app.js'), 'text/javascript; charset=utf-8']],
  ['/ui-helpers.js', [path.join(root, 'public', 'ui-helpers.js'), 'text/javascript; charset=utf-8']],
  ['/image-input.js', [path.join(root, 'public', 'image-input.js'), 'text/javascript; charset=utf-8']],
  ['/question-input.js', [path.join(root, 'public', 'question-input.js'), 'text/javascript; charset=utf-8']],
  ['/file-links.js', [path.join(root, 'public', 'file-links.js'), 'text/javascript; charset=utf-8']],
  ['/path-completion.js', [path.join(root, 'public', 'path-completion.js'), 'text/javascript; charset=utf-8']],
  ['/diagrams.js', [path.join(root, 'public', 'diagrams.js'), 'text/javascript; charset=utf-8']],
  ['/diagram-renderer.html', [path.join(root, 'public', 'diagram-renderer.html'), 'text/html; charset=utf-8']],
  ['/diagram-renderer.js', [path.join(root, 'public', 'diagram-renderer.js'), 'text/javascript; charset=utf-8']],
  ['/session-attention.js', [path.join(root, 'public', 'session-attention.js'), 'text/javascript; charset=utf-8']],
  ['/styles.css', [path.join(root, 'public', 'styles.css'), 'text/css; charset=utf-8']],
  ['/manage', [path.join(root, 'public', 'manage.html'), 'text/html; charset=utf-8']],
  ['/manage/', [path.join(root, 'public', 'manage.html'), 'text/html; charset=utf-8']],
  ['/manage.js', [path.join(root, 'public', 'manage.js'), 'text/javascript; charset=utf-8']],
  ['/manage.css', [path.join(root, 'public', 'manage.css'), 'text/css; charset=utf-8']],
  ['/tui', [path.join(root, 'public', 'tui.html'), 'text/html; charset=utf-8']],
  ['/tui/', [path.join(root, 'public', 'tui.html'), 'text/html; charset=utf-8']],
  ['/tui.js', [path.join(root, 'public', 'tui.js'), 'text/javascript; charset=utf-8']],
  ['/tui-keys.js', [path.join(root, 'public', 'tui-keys.js'), 'text/javascript; charset=utf-8']],
  ['/tui-scroll.js', [path.join(root, 'public', 'tui-scroll.js'), 'text/javascript; charset=utf-8']],
  ['/tui.css', [path.join(root, 'public', 'tui.css'), 'text/css; charset=utf-8']],
  ['/vendor/marked.mjs', [path.join(root, 'node_modules', 'marked', 'lib', 'marked.esm.js'), 'text/javascript; charset=utf-8']],
  ['/vendor/purify.mjs', [path.join(root, 'node_modules', 'dompurify', 'dist', 'purify.es.mjs'), 'text/javascript; charset=utf-8']],
  ['/vendor/xterm.mjs', [path.join(root, 'node_modules', '@xterm', 'xterm', 'lib', 'xterm.mjs'), 'text/javascript; charset=utf-8']],
  ['/vendor/xterm.css', [path.join(root, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'), 'text/css; charset=utf-8']],
  ['/vendor/xterm-addon-fit.mjs', [path.join(root, 'node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.mjs'), 'text/javascript; charset=utf-8']],
]);

// Allow only the locally installed browser bundle and its lazy diagram chunks.
const mermaidRoot = path.join(root, 'node_modules', 'mermaid', 'dist');
for (const filename of await readdir(mermaidRoot, { recursive: true })) {
  if (filename === 'mermaid.esm.min.mjs' || /^chunks\/mermaid\.esm\.min\/[\w.-]+\.mjs$/.test(filename)) {
    staticFiles.set(`/vendor/mermaid/${filename}`, [path.join(mermaidRoot, filename), 'text/javascript; charset=utf-8']);
  }
}

const configuredHosts = await loadHosts(hostsFile);
const configuredHostIds = new Set(configuredHosts.map((host) => host.id));
const hostsById = new Map();
const discoveredHostIds = new Set();
const appServers = new Map();
const uploadStores = new Map();
const browsers = new Set();
const terminals = new Map();
const rpcOperations = new RpcOperationCache();
const imageRegistry = new ImageRegistry();
const savedSessions = await new SavedSessions(
  process.env.CODEX_PANEL_SAVED_SESSIONS_STATE
    || path.join(process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state'), 'codex-panel', 'saved-sessions.json'),
  snapshot => broadcast({ type: 'savedSessions/changed', snapshot }),
).load();
const historyOverlay = await new ThreadHistoryOverlay({
  stateFile: process.env.CODEX_PANEL_HISTORY_STATE
    || path.join(process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state'), 'codex-panel', 'history-overlay.json'),
}).load();
const subscriptions = new ThreadSubscriptions({
  unsubscribe: async (hostId, threadId) => {
    const client = appServers.get(hostId);
    if (!client) return;
    await client.rpc('thread/unsubscribe', { threadId }, { timeoutMs: READ_RPC_TIMEOUT_MS });
  },
});

function supportsCodexUpdate(host) {
  return host.transport === 'proxy' && !host.socketPath;
}

function publicHost(host) {
  const client = appServers.get(host.id);
  return {
    id: host.id,
    label: host.label,
    defaultCwd: host.defaultCwd,
    updateSupported: supportsCodexUpdate(host),
    status: client?.status() ?? { connected: false, initialized: false },
  };
}

function publicHosts() {
  return [...hostsById.values()].map(publicHost);
}

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function broadcast(message) {
  for (const socket of browsers) send(socket, message);
}

function deduplicatedRpc(client, message) {
  const signature = JSON.stringify([message.hostId, message.method, message.params ?? {}]);
  return rpcOperations.run({
    clientId: message.clientId,
    operationId: message.operationId,
    signature,
  }, () => client.rpc(message.method, message.params ?? {}, { timeoutMs: rpcTimeoutFor(message.method) }));
}

function rpcTimeoutFor(method) {
  return uncertainMethods.has(method) || method === 'turn/interrupt'
    ? WRITE_RPC_TIMEOUT_MS
    : READ_RPC_TIMEOUT_MS;
}

function registerHost(host) {
  if (hostsById.has(host.id)) return appServers.get(host.id);
  hostsById.set(host.id, host);
  const client = new AppServerClient(host, { codexBinary });
  appServers.set(host.id, client);
  uploadStores.set(host.id, new UploadStore(client));
  client.on('status', (status) => broadcast({ type: 'host/status', hostId: host.id, status }));
  client.on('notification', (notification) => {
    if (notification.method.startsWith('command/exec/')) return;
    if (notification.method === 'thread/name/updated') {
      const entry = savedSessions.snapshot().entries.find(entry => entry.hostId === host.id && entry.id === notification.params.threadId);
      if (entry) savedSessions.change('metadata', [{ ...entry, title: notification.params.threadName || 'Untitled thread' }])
        .catch(error => console.warn(`[saved sessions] ${error.message}`));
    }
    trackThreadEvent(host.id, notification);
    historyOverlay.recordNotification(host.id, notification);
    const browserNotification = historyOverlay.compactNotification(host.id, notification);
    if (!browserNotification) return;
    broadcast({
      type: 'event',
      hostId: host.id,
      method: browserNotification.method,
      params: imageRegistry.decorate(host.id, browserNotification.params),
    });
  });
  client.on('serverRequest', (request) => {
    broadcast({ type: 'server/request', hostId: host.id, request });
  });
  client.on('warning', (error) => {
    console.warn(`[${host.id}] ${error.message}`);
  });
  return client;
}

function unregisterHost(hostId) {
  appServers.get(hostId)?.close();
  appServers.delete(hostId);
  uploadStores.delete(hostId);
  hostsById.delete(hostId);
  subscriptions.removeHost(hostId);
}

function trackThreadEvent(hostId, notification) {
  const threadId = notification.params?.threadId || notification.params?.thread?.id;
  if (!threadId) return;
  if (notification.method === 'turn/started') subscriptions.setActive(hostId, threadId, true);
  if (notification.method === 'turn/completed') subscriptions.setActive(hostId, threadId, false);
  if (notification.method === 'thread/status/changed') {
    subscriptions.setActive(hostId, threadId, notification.params?.status?.type === 'active');
  }
  if (notification.method === 'thread/closed') subscriptions.remove(hostId, threadId);
}

async function refreshDiscoveredHosts({ connect = true, notify = true } = {}) {
  const discovered = await discoverSocketHosts(socketHostsDirectory, { reservedIds: configuredHostIds });
  const nextIds = new Set(discovered.map((host) => host.id));
  let changed = false;
  for (const host of discovered) {
    if (discoveredHostIds.has(host.id)) continue;
    discoveredHostIds.add(host.id);
    const client = registerHost(host);
    changed = true;
    if (connect) client.connect().catch((error) => console.warn(`[${host.id}] ${error.message}`));
  }
  for (const hostId of [...discoveredHostIds]) {
    if (nextIds.has(hostId)) continue;
    discoveredHostIds.delete(hostId);
    unregisterHost(hostId);
    changed = true;
  }
  if (changed && notify) broadcast({ type: 'hosts/list', hosts: publicHosts() });
}

for (const host of configuredHosts) registerHost(host);
await refreshDiscoveredHosts({ connect: false, notify: false });

function managementInfo() {
  const local = [...hostsById.values()].find(supportsCodexUpdate);
  return {
    panelHost: hostname(),
    panelUser: userInfo().username,
    socketHostsDirectory,
    localHostId: local?.id || null,
    hosts: publicHosts(),
  };
}

async function readRegisteredImage(entry) {
  let decoded;
  if (entry.source.type === 'inline') {
    decoded = decodeImageSource(entry.source.data);
  } else {
    const client = appServers.get(entry.hostId);
    if (!client) throw new Error('Image host is no longer available');
    const result = await client.rpc('fs/readFile', { path: entry.source.path }, { timeoutMs: WRITE_RPC_TIMEOUT_MS });
    decoded = decodeImageSource(result.dataBase64);
  }
  if (!decoded.data.length || decoded.data.length > MAX_IMAGE_BYTES) throw new Error('Image is empty or exceeds the 20 MB limit');
  const contentType = detectImageType(decoded.data);
  if (!contentType) throw new Error('Unsupported or invalid image file');
  return { data: decoded.data, contentType };
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || '/', 'http://panel.invalid');
  const requestPath = url.pathname;
  if (requestPath.startsWith('/api/uploads') || requestPath === '/api/storage') {
    try {
      const origin = request.headers.origin;
      if (origin && new URL(origin).host !== request.headers.host) throw new Error('Cross-origin request refused');
      if (request.headers['sec-fetch-site'] === 'cross-site') throw new Error('Cross-origin request refused');
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Type', 'application/json');
      if (requestPath === '/api/storage' && !url.searchParams.has('host') && request.method === 'GET') {
        response.end(JSON.stringify({ panelHost: hostname(), ...await panelDisk() }));
        return;
      }
      const hostId = url.searchParams.get('host');
      const store = uploadStores.get(hostId);
      if (!store || !appServers.get(hostId)?.status().initialized) throw new Error('Host disconnected; storage is unknown');
      let result;
      if (requestPath === '/api/storage' && request.method === 'GET') result = await store.status();
      else if (requestPath === '/api/uploads' && request.method === 'POST') {
        const manifest = JSON.parse((await readBody(request, 16384)).toString());
        result = await store.begin(manifest.files);
      } else {
        const match = /^\/api\/uploads\/([a-f0-9]{32})(\/finish)?$/.exec(requestPath);
        if (!match) throw new Error('Invalid upload request');
        if (request.method === 'PUT' && !match[2]) {
          result = await store.chunk(match[1], Number(url.searchParams.get('offset')), await readBody(request, CHUNK_BYTES));
        } else if (request.method === 'POST' && match[2]) result = await store.finish(match[1]);
        else if (request.method === 'DELETE' && !match[2]) { await store.abort(match[1]); result = {}; }
        else throw new Error('Invalid upload method');
      }
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (request.method !== 'GET') {
    response.writeHead(405, { Allow: 'GET' });
    response.end('Method not allowed');
    return;
  }

  if (requestPath === '/api/health') {
    const body = JSON.stringify({
      ok: true,
      hosts: publicHosts(),
    });
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(body);
    return;
  }

  if (requestPath === '/api/manage') {
    const body = JSON.stringify(managementInfo());
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(body);
    return;
  }

  if (requestPath.startsWith('/api/images/')) {
    const imageId = requestPath.slice('/api/images/'.length);
    const entry = imageRegistry.get(imageId);
    if (!entry) {
      response.writeHead(404);
      response.end('Image reference expired');
      return;
    }
    try {
      const upload = entry.source.type === 'path' && UploadStore.reference(entry.source.path);
      if (upload) {
        const store = uploadStores.get(entry.hostId);
        if (!store) throw new Error('Image host is no longer available');
        await store.serve(upload, response);
        return;
      }
      const image = await readRegisteredImage(entry);
      response.writeHead(200, {
        'Content-Type': image.contentType,
        'Content-Length': image.data.length,
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(image.data);
    } catch (error) {
      if (response.headersSent) { response.destroy(); return; }
      response.writeHead(422, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end(error.message);
    }
    return;
  }

  const entry = staticFiles.get(requestPath);
  if (!entry) {
    response.writeHead(404);
    response.end('Not found');
    return;
  }

  try {
    const [filename, contentType] = entry;
    const body = await readFile(filename);
    const styleSource = requestPath === '/tui' || requestPath === '/tui/'
      ? "style-src 'self' 'unsafe-inline'"
      : "style-src 'self'";
    response.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': requestPath === '/diagram-renderer.html'
        ? "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data: blob:; font-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
        : `default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; ${styleSource}; script-src 'self'; base-uri 'none'; frame-ancestors 'none'`,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    response.end(body);
  } catch (error) {
    response.writeHead(500);
    response.end(error.message);
  }
});

async function readBody(request, maximum) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maximum) throw new Error('Upload request is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const webSockets = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  if (request.url !== '/ws') {
    socket.destroy();
    return;
  }

  const origin = request.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== request.headers.host) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
    } catch {
      socket.destroy();
      return;
    }
  }

  webSockets.handleUpgrade(request, socket, head, (ws) => webSockets.emit('connection', ws));
});

webSockets.on('connection', (socket) => {
  socket.isAlive = true;
  browsers.add(socket);
  send(socket, { type: 'welcome', hosts: publicHosts(), savedSessions: savedSessions.snapshot() });
  for (const [hostId, client] of appServers) {
    for (const request of client.serverRequests.values()) send(socket, { type: 'server/request', hostId, request });
  }

  socket.on('pong', () => {
    socket.isAlive = true;
  });

  socket.on('message', async (data) => {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      send(socket, { type: 'error', message: 'Invalid browser message' });
      return;
    }

    if (message.type === 'rpc' && message.method === 'panel/savedSessions') {
      try {
        if (!['add', 'remove', 'import'].includes(message.params?.action)) throw new Error('Invalid saved sessions action');
        const result = await savedSessions.change(message.params.action, message.params.entries);
        send(socket, { type: 'rpc/result', requestId: message.requestId, result });
      } catch (error) {
        send(socket, { type: 'rpc/error', requestId: message.requestId, message: error.message });
      }
      return;
    }
    const host = hostsById.get(message.hostId);
    const client = appServers.get(message.hostId);
    if (!host || !client) {
      send(socket, { type: 'error', requestId: message.requestId, message: 'Unknown host' });
      return;
    }

    try {
      if (message.type === 'codex/status') {
        if (!supportsCodexUpdate(host)) throw new Error('Codex updates are managed on that host');
        send(socket, { type: 'codex/status', hostId: host.id, status: await codexUpdateManager.status() });
        return;
      }

      if (message.type === 'codex/update' || message.type === 'codex/restart') {
        if (!supportsCodexUpdate(host)) throw new Error('Codex updates are managed on that host');
        const action = message.type === 'codex/update' ? 'update' : 'restart';
        send(socket, { type: 'codex/action', hostId: host.id, action, state: 'running' });
        const result = action === 'update'
          ? await codexUpdateManager.update()
          : await codexUpdateManager.restart();
        send(socket, { type: 'codex/status', hostId: host.id, status: result.status });
        send(socket, { type: 'codex/action', hostId: host.id, action, state: 'completed', output: result.output });
        return;
      }

      if (message.type === 'terminal/start') {
        await startTerminal(socket, host, message.params);
        return;
      }

      if (message.type === 'terminal/input') {
        const terminal = requireTerminal(socket);
        if (typeof message.data !== 'string' || Buffer.byteLength(message.data, 'utf8') > 65536) {
          throw new Error('Invalid terminal input');
        }
        terminal.write(message.data);
        return;
      }

      if (message.type === 'terminal/resize') {
        const terminal = requireTerminal(socket);
        const size = terminalSize(message.cols, message.rows);
        terminal.resize(size.cols, size.rows);
        return;
      }

      if (message.type === 'terminal/stop') {
        stopTerminal(socket);
        return;
      }

      if (message.type === 'host/connect') {
        await client.connect();
        send(socket, { type: 'host/connected', hostId: message.hostId });
        return;
      }

      if (message.type === 'thread/view') {
        subscriptions.view(socket, host.id, message.threadId || null);
        return;
      }

      if (message.type === 'rpc') {
        if (message.method === 'panel/question/answer' || message.method === 'panel/question/dismiss') {
          const dismiss = message.method === 'panel/question/dismiss';
          const pending = client.serverRequests.get(message.params?.requestId);
          if (dismiss && !pending) {
            // A different client may have resolved it while this card was open.
            send(socket, { type: 'server/resolved', hostId: host.id, serverRequestId: message.params?.requestId });
            send(socket, { type: 'rpc/result', requestId: message.requestId, result: { alreadyResolved: true } });
            return;
          }
          if (pending?.method !== 'item/tool/requestUserInput' || pending.params.threadId !== message.params.threadId) {
            throw new Error('This question is no longer pending in this session.');
          }
          for (const question of dismiss ? [] : pending.params.questions) {
            const answers = message.params.answers?.[question.id]?.answers;
            if (!Array.isArray(answers) || !answers.length || answers.some((answer) => typeof answer !== 'string' || !answer.trim())) {
              throw new Error('Answer each question before sending.');
            }
          }
          client.respondToServerRequest(pending.id, { answers: dismiss ? {} : message.params.answers });
          broadcast({ type: 'server/resolved', hostId: host.id, serverRequestId: pending.id });
          send(socket, { type: 'rpc/result', requestId: message.requestId, result: { submitted: true } });
          return;
        }
        if (message.method === 'panel/activity/read') {
          const item = historyOverlay.readActivity(
            host.id,
            message.params?.threadId,
            message.params?.turnId,
            message.params?.itemId,
          );
          if (!item) throw new Error('Activity detail is no longer available');
          send(socket, {
            type: 'rpc/result',
            requestId: message.requestId,
            result: { item: imageRegistry.decorate(host.id, item) },
          });
          return;
        }
        if (!allowedMethods.has(message.method)) {
          throw new Error(`RPC method is not enabled: ${message.method}`);
        }
        const threadId = message.params?.threadId;
        const imageSend = ['turn/start', 'turn/steer'].includes(message.method) && message.uploadId;
        const store = uploadStores.get(host.id);
        if (imageSend) await store.pin(message.uploadId, threadId, message.params.input);
        if (message.method === 'thread/resume' && threadId) await subscriptions.reserve(host.id, threadId);
        const pendingSubscription = message.method === 'thread/start'
          ? `pending:${message.clientId}:${message.requestId}`
          : null;
        if (pendingSubscription) await subscriptions.reserve(host.id, pendingSubscription);
        let result;
        const steerKnownItemIds = message.method === 'turn/steer'
          ? (historyOverlay.messageIdentities.get(`${host.id}\n${threadId}\n${message.params?.expectedTurnId}`) || []).map((item) => item.id) : [];
        try {
          result = await deduplicatedRpc(client, message);
          if (imageSend) await store.sent(message.uploadId, null, result?.turn?.id || result?.turnId || message.params.expectedTurnId)
            .catch((error) => console.warn(`[uploads] ${error.message}`));
        } catch (error) {
          if (imageSend) await store.sent(message.uploadId, error).catch((storageError) => console.warn(`[uploads] ${storageError.message}`));
          throw error;
        } finally {
          if (pendingSubscription) subscriptions.remove(host.id, pendingSubscription);
        }
        const subscribedThreadId = result?.thread?.id || threadId;
        if (message.method === 'thread/list') {
          const savedIds = new Set(savedSessions.snapshot().entries.filter(entry => entry.hostId === host.id).map(entry => entry.id));
          const entries = (result.data || []).filter(thread => savedIds.has(thread.id)).map(thread => ({
            hostId: host.id, id: thread.id, title: thread.name || thread.preview || 'Untitled thread', cwd: thread.cwd || '',
          }));
          if (entries.length) await savedSessions.change('metadata', entries).catch(error => console.warn(`[saved sessions] ${error.message}`));
        }
        if (['thread/start', 'thread/resume'].includes(message.method) && subscribedThreadId) {
          subscriptions.touch(host.id, subscribedThreadId);
          subscriptions.setActive(host.id, subscribedThreadId, result?.thread?.status?.type === 'active');
        }
        if (message.method === 'thread/unsubscribe' && threadId) subscriptions.remove(host.id, threadId);
        if (['turn/start', 'turn/steer'].includes(message.method) && threadId) subscriptions.touch(host.id, threadId);
        if (message.method === 'turn/steer' && threadId) {
          try {
            const panelSteer = await historyOverlay.recordSteer({
              hostId: host.id,
              threadId,
              turnId: message.params?.expectedTurnId,
              input: message.params?.input,
              operationId: message.operationId,
              clientId: message.params?.clientUserMessageId,
              knownItemIds: steerKnownItemIds,
            });
            result = { ...result, panelSteer };
            if (panelSteer?.item?.clientId?.startsWith('panel-question:')) {
              broadcast({ type: 'event', hostId: host.id, method: 'panel/question/accepted',
                params: { threadId, turnId: message.params.expectedTurnId, ...panelSteer } });
            }
          } catch (error) {
            console.warn(`Could not save accepted steer: ${error.message}`);
          }
        }
        const browserResult = message.method === 'thread/turns/list'
          ? historyOverlay.decorate(host.id, threadId, result)
          : result;
        send(socket, {
          type: 'rpc/result',
          requestId: message.requestId,
          result: imageRegistry.decorate(host.id, browserResult),
        });
        return;
      }

      if (message.type === 'server/respond') {
        client.respondToServerRequest(message.serverRequestId, message.result);
        broadcast({
          type: 'server/resolved',
          hostId: message.hostId,
          serverRequestId: message.serverRequestId,
        });
        return;
      }

      if (message.type === 'server/reject') {
        client.rejectServerRequest(message.serverRequestId, message.message);
        broadcast({
          type: 'server/resolved',
          hostId: message.hostId,
          serverRequestId: message.serverRequestId,
        });
        return;
      }

      throw new Error(`Unknown message type: ${message.type}`);
    } catch (error) {
      if (message.type === 'codex/update' || message.type === 'codex/restart') {
        send(socket, {
          type: 'codex/action',
          hostId: message.hostId,
          action: message.type === 'codex/update' ? 'update' : 'restart',
          state: 'failed',
          message: error.message,
        });
        return;
      }
      send(socket, {
        type: message.type === 'rpc' ? 'rpc/error' : 'error',
        requestId: message.requestId,
        message: error.message,
        code: error.code,
        uncertain: uncertainFailureCodes.has(error.code) && uncertainMethods.has(message.method),
      });
    }
  });

  socket.on('close', () => {
    stopTerminal(socket);
    browsers.delete(socket);
    subscriptions.release(socket);
  });
});

async function startTerminal(socket, host, params = {}) {
  stopTerminal(socket);
  const size = terminalSize(params.cols, params.rows);
  const env = {
    ...process.env,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  };
  let tokenEnvName = null;
  if (host.tokenFile) {
    env[remoteTokenEnvName] = (await readFile(host.tokenFile, 'utf8')).trim();
    tokenEnvName = remoteTokenEnvName;
  }
  const args = buildCodexArgs(host, params, tokenEnvName);
  const terminal = spawnPty(codexBinary, args, {
    name: 'xterm-256color',
    cols: size.cols,
    rows: size.rows,
    cwd: root,
    env,
  });
  terminals.set(socket, terminal);
  terminal.onData((data) => {
    send(socket, { type: 'terminal/data', data });
  });
  terminal.onExit(({ exitCode, signal }) => {
    if (terminals.get(socket) !== terminal) return;
    terminals.delete(socket);
    send(socket, {
      type: 'terminal/exit',
      exitCode,
      signal,
    });
  });
  send(socket, { type: 'terminal/started', hostId: host.id, threadId: params.threadId || null });
}

function requireTerminal(socket) {
  const terminal = terminals.get(socket);
  if (!terminal) throw new Error('No browser terminal is running');
  return terminal;
}

function stopTerminal(socket) {
  const terminal = terminals.get(socket);
  if (!terminal) return;
  terminals.delete(socket);
  try {
    terminal.kill();
  } catch {
    // The PTY already exited.
  }
}

const keepAlive = setInterval(() => {
  rpcOperations.prune();
  imageRegistry.prune();
  subscriptions.prune().catch((error) => console.warn(`[subscriptions] ${error.message}`));
  for (const socket of browsers) {
    if (!socket.isAlive) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, 30000);

const hostDiscovery = setInterval(() => {
  refreshDiscoveredHosts().catch((error) => console.warn(`[host discovery] ${error.message}`));
}, 5000);

let cleaningUploads = false;
const uploadCleanup = setInterval(async () => {
  if (cleaningUploads) return;
  cleaningUploads = true;
  try {
    for (const [hostId, store] of uploadStores) {
      if (!appServers.get(hostId)?.status().initialized) continue;
      await store.status().catch((error) => console.warn(`[uploads:${hostId}] ${error.message}`));
    }
  } finally { cleaningUploads = false; }
}, 5 * 60 * 1000);

server.listen(listenPort, listenHost, () => {
  console.log(`Codex Panel listening on http://${listenHost}:${listenPort}`);
  for (const [hostId, client] of appServers) {
    client.connect().catch((error) => console.warn(`[${hostId}] ${error.message}`));
  }
});

function shutdown() {
  clearInterval(keepAlive);
  clearInterval(hostDiscovery);
  clearInterval(uploadCleanup);
  for (const client of appServers.values()) client.close();
  for (const socket of terminals.keys()) stopTerminal(socket);
  for (const socket of browsers) socket.close(1001, 'Panel restarting');
  webSockets.close();
  server.close(() => savedSessions.pending.finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
