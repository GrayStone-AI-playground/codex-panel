import { clearPanelAccessNotice, panelFetch, panelReconnectDelay } from './ui-helpers.js';

const elements = {
  panelConnection: document.querySelector('#panelConnection'),
  hostList: document.querySelector('#hostList'),
  refreshStatus: document.querySelector('#refreshStatus'),
  localControls: document.querySelector('#localControls'),
  codexVersion: document.querySelector('#codexVersion'),
  daemonDot: document.querySelector('#daemonDot'),
  updateCodex: document.querySelector('#updateCodex'),
  restartCodex: document.querySelector('#restartCodex'),
  actionResult: document.querySelector('#actionResult'),
  panelAddress: document.querySelector('#panelAddress'),
  daemonCommand: document.querySelector('#daemonCommand'),
  daemonUnitText: document.querySelector('#daemonUnitText'),
  tunnelCommand: document.querySelector('#tunnelCommand'),
  unitText: document.querySelector('#unitText'),
  enableCommand: document.querySelector('#enableCommand'),
  setupNote: document.querySelector('#setupNote'),
};

const state = {
  info: null,
  hosts: [],
  socket: null,
  connected: false,
  codexStatus: null,
  action: null,
  reconnectTimer: null,
};

function socketUrl() {
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`;
}

function connect() {
  clearTimeout(state.reconnectTimer);
  const socket = new WebSocket(socketUrl());
  state.socket = socket;
  socket.addEventListener('open', () => {
    clearPanelAccessNotice();
    state.connected = true;
    renderConnection();
  });
  socket.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'welcome' || message.type === 'hosts/list') {
      state.hosts = message.hosts || [];
      renderHosts();
      requestCodexStatus();
    } else if (message.type === 'host/status') {
      const host = state.hosts.find((candidate) => candidate.id === message.hostId);
      if (host) host.status = message.status;
      renderHosts();
    } else if (message.type === 'codex/status' && message.hostId === state.info?.localHostId) {
      state.codexStatus = message.status;
      renderCodexStatus();
    } else if (message.type === 'codex/action' && message.hostId === state.info?.localHostId) {
      state.action = message.state === 'running' ? message.action : null;
      if (message.state === 'failed') showResult(message.message || 'Action failed.', 'error');
      else showResult(message.state === 'running'
        ? `${message.action === 'update' ? 'Updating Codex' : 'Restarting App Server'}…`
        : message.output || 'Completed.');
      renderCodexStatus();
    } else if (message.type === 'error') {
      state.action = null;
      showResult(message.message || 'Action failed', 'error');
      renderCodexStatus();
    }
  });
  socket.addEventListener('close', async () => {
    state.connected = false;
    renderConnection();
    state.reconnectTimer = setTimeout(connect, await panelReconnectDelay());
  });
}

function send(message) {
  if (!state.connected) {
    showResult('Panel is disconnected. Wait for it to reconnect.', 'error');
    return false;
  }
  state.socket.send(JSON.stringify(message));
  return true;
}

function requestCodexStatus() {
  if (state.connected && state.info?.localHostId) {
    send({ type: 'codex/status', hostId: state.info.localHostId });
  }
}

function renderConnection() {
  elements.panelConnection.lastChild.textContent = state.connected ? ' Connected' : ' Reconnecting';
  elements.panelConnection.querySelector('.status-dot').dataset.state = state.connected ? 'online' : 'offline';
}

function renderHosts() {
  elements.hostList.replaceChildren();
  for (const host of state.hosts) {
    const row = document.createElement('div');
    row.className = 'host';
    const dot = document.createElement('span');
    dot.className = 'status-dot';
    dot.dataset.state = host.status?.initialized ? 'online' : 'offline';
    const identity = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = host.label;
    const id = document.createElement('small');
    id.textContent = host.id === state.info?.localHostId ? `${host.id} · local` : `${host.id} · forwarded socket`;
    identity.append(name, id);
    const status = document.createElement('span');
    status.className = 'host-state';
    status.textContent = host.status?.initialized ? 'Connected' : host.status?.state === 'connecting' ? 'Connecting…' : 'Offline';
    row.append(dot, identity, status);
    elements.hostList.append(row);
  }
  if (!state.hosts.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'No App Server hosts found.';
    elements.hostList.append(empty);
  }
}

function renderCodexStatus() {
  const status = state.codexStatus;
  elements.localControls.hidden = !state.info?.localHostId;
  elements.daemonDot.dataset.state = status?.daemonRunning ? 'online' : 'offline';
  if (!status) {
    elements.codexVersion.textContent = 'Checking the installed Codex version…';
  } else if (status.updateAvailable) {
    elements.codexVersion.textContent = `Codex ${status.latestVersion} is available. Installed ${status.installedVersion}.`;
  } else if (status.restartNeeded) {
    elements.codexVersion.textContent = `CLI ${status.installedVersion} · daemon ${status.appServerVersion}. Restart needed.`;
  } else if (!status.daemonRunning) {
    elements.codexVersion.textContent = `CLI ${status.installedVersion || 'unknown'} · App Server offline.`;
  } else {
    elements.codexVersion.textContent = `CLI ${status.installedVersion || 'unknown'} · daemon ${status.appServerVersion || 'unknown'}`;
  }
  elements.updateCodex.textContent = state.action === 'update' ? 'Updating…' : 'Check & update Codex';
  elements.restartCodex.textContent = state.action === 'restart'
    ? 'Restarting…'
    : status?.daemonRunning ? 'Restart App Server' : 'Recover App Server';
  elements.updateCodex.disabled = Boolean(state.action);
  elements.restartCodex.disabled = Boolean(state.action);
}

function showResult(text, kind = 'info') {
  elements.actionResult.hidden = false;
  elements.actionResult.dataset.kind = kind;
  elements.actionResult.textContent = text;
}

function validSimple(value) {
  return value && !/\s/.test(value);
}

function renderGuide() {
  if (!state.info) return;
  const panelAddress = elements.panelAddress.value.trim();
  const valid = /^[a-z0-9.-]+(?::\d+)?$/i.test(panelAddress) && validSimple(panelAddress);
  if (!valid) {
    elements.setupNote.textContent = 'Enter the hostname or address used to SSH into this Panel machine.';
    return;
  }
  const remoteSocket = '$HOME/.codex/app-server-control/app-server-control.sock';
  const panelSocket = `${state.info.socketHostsDirectory}/$(hostname -s).sock`;
  const unitRemoteSocket = '%h/.codex/app-server-control/app-server-control.sock';
  const unitPanelSocket = `${state.info.socketHostsDirectory}/%l.sock`;
  const sshOptions = [
    '-o ExitOnForwardFailure=yes',
    '-o ServerAliveInterval=30',
    '-o ServerAliveCountMax=3',
  ];
  elements.daemonCommand.textContent = 'codex app-server daemon start';
  elements.tunnelCommand.textContent = [
    'ssh -NT \\',
    ...sshOptions.map((option) => `  ${option} \\`),
    `  -R ${panelSocket}:${remoteSocket} \\`,
    `  ${state.info.panelUser}@${panelAddress}`,
  ].join('\n');
  elements.daemonUnitText.textContent = `[Unit]
Description=Managed Codex App Server
After=network.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=forking
# Set this to an existing working directory on the remote machine.
WorkingDirectory=%h
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
# Replace this Codex path if command -v codex shows a different location.
ExecStartPre=%h/.local/bin/codex app-server daemon stop
ExecStart=%h/.local/bin/codex app-server daemon start
ExecStop=%h/.local/bin/codex app-server daemon stop
Restart=always
RestartSec=2

[Install]
WantedBy=default.target`;
  elements.unitText.textContent = `[Unit]\nDescription=Forward Codex App Server to ${state.info.panelHost}\nAfter=network-online.target codex-managed-app-server.service\nWants=network-online.target codex-managed-app-server.service\n\n[Service]\nType=simple\nExecStart=/usr/bin/ssh -NT ${sshOptions.join(' ')} -R ${unitPanelSocket}:${unitRemoteSocket} ${state.info.panelUser}@${panelAddress}\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target`;
  elements.enableCommand.textContent = 'systemctl --user daemon-reload\nsystemctl --user enable --now codex-managed-app-server.service\nsystemctl --user enable codex-panel-tunnel.service\nsystemctl --user restart codex-panel-tunnel.service';
  elements.setupNote.textContent = 'The remote machine’s short hostname becomes its Panel name. It will be detected within 5 seconds. No hosts.json edit or Panel restart is needed.';
}

elements.refreshStatus.addEventListener('click', () => {
  requestCodexStatus();
  fetchInfo();
});
elements.updateCodex.addEventListener('click', () => {
  if (!send({ type: 'codex/update', hostId: state.info.localHostId })) return;
  state.action = 'update';
  renderCodexStatus();
});
elements.restartCodex.addEventListener('click', () => {
  const running = state.codexStatus?.daemonRunning;
  if (!window.confirm(running
    ? 'Restart the local App Server now? Active turns may be interrupted.'
    : 'Start the local App Server now?')) return;
  if (!send({ type: 'codex/restart', hostId: state.info.localHostId })) return;
  state.action = 'restart';
  renderCodexStatus();
});
for (const input of [elements.panelAddress]) {
  input.addEventListener('input', renderGuide);
}
for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    const source = document.querySelector(`#${button.dataset.copy}`);
    try {
      await navigator.clipboard.writeText(source.textContent);
      const old = button.textContent;
      button.textContent = 'Copied';
      setTimeout(() => { button.textContent = old; }, 1200);
    } catch {
      showResult('Clipboard access failed. Select the text and copy it manually.', 'error');
    }
  });
}

async function fetchInfo() {
  try {
    const response = await panelFetch('/api/manage', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    state.info = await response.json();
    state.hosts = state.info.hosts || state.hosts;
    if (!elements.panelAddress.value) elements.panelAddress.value = state.info.panelHost;
    renderHosts();
    renderCodexStatus();
    renderGuide();
    requestCodexStatus();
    refreshStorage();
  } catch (error) {
    showResult(`Could not read Panel status: ${error.message}`, 'error');
  }
}

let storageRefreshing = false;
function storageSize(bytes) { return `${(bytes / 1024 ** 3).toFixed(1)} GB`; }

async function refreshStorage() {
  if (storageRefreshing) return;
  storageRefreshing = true;
  const panel = document.querySelector('#panelDisk');
  const list = document.querySelector('#uploadStorage');
  try {
    const response = await panelFetch('/api/storage', { signal: AbortSignal.timeout(10000) });
    const disk = await response.json();
    if (!response.ok) throw new Error(disk.error);
    panel.textContent = `Panel host · ${disk.panelHost}: ${storageSize(disk.diskUsed)} / ${storageSize(disk.total)} used · ${storageSize(disk.free)} available`;
    panel.dataset.low = String(disk.free < 5 * 1024 ** 3);
    list.replaceChildren();
    await Promise.all(state.hosts.map(async (host) => {
      const row = document.createElement('div');
      row.className = 'storage-row';
      row.textContent = `${host.label}: ${host.status?.initialized ? 'Checking image storage…' : 'Offline — disk usage unknown'}`;
      list.append(row);
      if (!host.status?.initialized) return;
      try {
        const result = await panelFetch(`/api/storage?host=${encodeURIComponent(host.id)}`, { signal: AbortSignal.timeout(60000) });
        const storage = await result.json();
        if (!result.ok) throw new Error(storage.error);
        row.textContent = `${host.label} · uploads ${storageSize(storage.used)} / ${storageSize(storage.cap)} (${storageSize(storage.protected)} protected) · disk ${storageSize(storage.diskUsed)} / ${storageSize(storage.total)} used · ${storageSize(storage.free)} available`;
        row.dataset.low = String(storage.free < storage.reserve || storage.protected >= storage.cap);
        row.title = storage.directory;
        const unknown = storage.pins.filter((pin) => !pin.confirmed).length;
        if (unknown) row.textContent += ` · ${unknown} uncertain send(s) kept safe`;
      } catch (error) { row.textContent = `${host.label}: storage unknown — ${error.message}`; }
    }));
  } catch (error) { panel.textContent = `Panel disk usage unknown — ${error.message}`; }
  finally { storageRefreshing = false; }
}

setInterval(() => { if (!document.hidden) refreshStorage(); }, 30000);

fetchInfo();
connect();
