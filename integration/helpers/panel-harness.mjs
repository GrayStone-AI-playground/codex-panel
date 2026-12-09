import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = fileURLToPath(new URL('../../', import.meta.url));

export async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function startPanel({ fixture, fakeServers, directory, port: requestedPort }) {
  const port = requestedPort ?? await unusedPort();
  const hostsFile = path.join(directory, 'hosts.json');
  const hostsDirectory = path.join(directory, 'socket-hosts');
  await mkdir(hostsDirectory, { recursive: true });
  await writeFile(hostsFile, `${JSON.stringify({
    fixture: fixture.recordedAgainst,
    hosts: fixture.hosts.map((host, index) => ({
      id: host.id,
      label: host.label,
      transport: 'websocket',
      url: fakeServers[index].url,
      defaultCwd: host.defaultCwd,
    })),
  }, null, 2)}\n`);

  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: appRoot,
    env: {
      ...process.env,
      CODEX_PANEL_HOST: '127.0.0.1',
      CODEX_PANEL_PORT: String(port),
      CODEX_PANEL_HOSTS_FILE: hostsFile,
      CODEX_PANEL_HOSTS_DIR: hostsDirectory,
      CODEX_PANEL_HISTORY_STATE: path.join(directory, 'history-overlay.json'),
      CODEX_PANEL_SAVED_SESSIONS_STATE: path.join(directory, 'saved-sessions.json'),
      CODEX_PANEL_CODEX_BIN: path.join(directory, 'real-codex-must-not-run'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = [];
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => output.push(chunk));
  child.stderr.on('data', (chunk) => output.push(chunk));

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Panel did not start:\n${output.join('')}`)), 10000);
    const inspect = () => {
      if (!output.join('').includes('Codex Panel listening')) return;
      clearTimeout(timeout);
      child.off('exit', exited);
      resolve();
    };
    const exited = (code, signal) => {
      clearTimeout(timeout);
      reject(new Error(`Panel exited before startup (${code ?? signal}):\n${output.join('')}`));
    };
    child.once('exit', exited);
    child.stdout.on('data', inspect);
  }).catch(async (error) => {
    await stopPanel({ child });
    throw error;
  });

  return {
    child,
    output,
    url: `http://127.0.0.1:${port}`,
  };
}

export async function stopPanel(panel) {
  const child = panel?.child;
  if (!child || child.exitCode != null || child.signalCode != null) return;
  const exited = once(child, 'exit');
  const forced = setTimeout(() => child.kill('SIGKILL'), 3000);
  forced.unref();
  child.kill('SIGTERM');
  try {
    await exited;
  } finally {
    clearTimeout(forced);
  }
}
