import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverSocketHosts, validateHost } from '../lib/hosts.mjs';

test('accepts a loopback SSH tunnel endpoint', () => {
  const host = validateHost({
    id: 'build-1',
    label: 'Build host',
    url: 'ws://127.0.0.1:3121',
    defaultCwd: '/srv/work',
  });
  assert.equal(host.id, 'build-1');
  assert.equal(host.transport, 'websocket');
  assert.equal(host.url, 'ws://127.0.0.1:3121/');
});

test('accepts the default managed App Server proxy', () => {
  const host = validateHost({
    id: 'local',
    label: 'Local',
    transport: 'proxy',
    defaultCwd: '/srv/work',
  });
  assert.equal(host.transport, 'proxy');
  assert.equal(host.socketPath, null);
  assert.equal(host.url, null);
});

test('accepts a forwarded managed App Server socket', () => {
  const host = validateHost({
    id: 'build-1',
    label: 'Build host',
    transport: 'proxy',
    socketPath: '/run/user/1000/codex-hosts/build-1.sock',
  });
  assert.equal(host.socketPath, '/run/user/1000/codex-hosts/build-1.sock');
});

test('rejects a relative managed App Server socket path', () => {
  assert.throws(
    () => validateHost({ id: 'bad', label: 'Bad', transport: 'proxy', socketPath: 'bad.sock' }),
    /absolute path/,
  );
});

test('rejects an unauthenticated plain WebSocket exposed on the network', () => {
  assert.throws(
    () => validateHost({ id: 'unsafe', label: 'Unsafe', url: 'ws://192.0.2.20:3020' }),
    /non-loopback/,
  );
});

test('accepts a secure WebSocket endpoint', () => {
  const host = validateHost({ id: 'secure', label: 'Secure', url: 'wss://codex.example.test/socket' });
  assert.equal(host.url, 'wss://codex.example.test/socket');
});

test('discovers forwarded sockets without per-host config', async () => {
  const entries = [
    { name: 'build-1.sock', isSocket: () => true },
    { name: 'notes.txt', isSocket: () => false },
    { name: 'bad name.sock', isSocket: () => true },
    { name: 'local.sock', isSocket: () => true },
  ];
  const hosts = await discoverSocketHosts('/run/user/1000/codex-hosts', {
    reservedIds: new Set(['local']),
    readDirectory: async () => entries,
  });
  assert.deepEqual(hosts.map((host) => host.id), ['build-1']);
  assert.equal(hosts[0].socketPath, '/run/user/1000/codex-hosts/build-1.sock');
});
