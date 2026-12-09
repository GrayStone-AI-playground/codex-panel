import assert from 'node:assert/strict';
import test from 'node:test';
import { CodexUpdateManager, compareCodexVersions, parseCodexVersion } from '../lib/codex-update.mjs';

test('parses and compares Codex versions', () => {
  assert.equal(parseCodexVersion('codex-cli 0.152.1'), '0.152.1');
  assert.equal(compareCodexVersions('0.153.0', '0.152.1'), 1);
  assert.equal(compareCodexVersions('0.152.1', '0.152.1'), 0);
});

test('reports installed, cached, and running daemon versions', async () => {
  const manager = new CodexUpdateManager({
    codexBinary: '/codex',
    run: async (_file, args) => args[0] === '--version'
      ? 'codex-cli 0.152.1'
      : `warning\n${JSON.stringify({ status: 'running', appServerVersion: '0.151.0' })}`,
    readText: async () => JSON.stringify({
      latest_version: '0.153.0',
      last_checked_at: '2026-09-02T20:03:39Z',
    }),
  });
  assert.deepEqual(await manager.status(), {
    installedVersion: '0.152.1',
    appServerVersion: '0.151.0',
    daemonRunning: true,
    latestVersion: '0.153.0',
    lastCheckedAt: '2026-09-02T20:03:39Z',
    updateAvailable: true,
    restartNeeded: true,
    action: null,
  });
});

test('uses fixed commands for update and systemd-owned daemon restart', async () => {
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, args]);
    if (args[0] === '--version') return 'codex-cli 0.152.1';
    if (args[0] === 'app-server' && args[2] === 'version') {
      return JSON.stringify({ status: 'running', appServerVersion: '0.152.1' });
    }
    return '';
  };
  const manager = new CodexUpdateManager({
    codexBinary: '/codex',
    run,
    readText: async () => '{}',
  });
  await manager.update();
  await manager.restart();
  assert.deepEqual(calls.filter(([, args]) => args[0] === 'update'), [['/codex', ['update']]]);
  assert.deepEqual(calls.filter(([file]) => file === '/usr/bin/systemctl'), [
    ['/usr/bin/systemctl', ['--user', 'restart', 'codex-managed-app-server.service']],
  ]);
});

test('fails if the systemd-owned daemon does not become reachable', async () => {
  const run = async (file, args) => {
    if (args[0] === '--version') return 'codex-cli 0.152.1';
    if (args[2] === 'version') return JSON.stringify({ status: 'notRunning', appServerVersion: null });
    return '';
  };
  const manager = new CodexUpdateManager({
    codexBinary: '/codex',
    run,
    readText: async () => '{}',
  });

  await assert.rejects(() => manager.restart(), /did not come back/);
});
