import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCodexArgs,
  terminalSize,
  validateTerminalTarget,
} from '../lib/terminal-session.mjs';

const host = { transport: 'websocket', url: 'ws://127.0.0.1:3020/' };
const threadId = '019cf000-1234-7abc-8def-0123456789ab';

test('builds a new remote TUI command for the selected workspace', () => {
  assert.deepEqual(buildCodexArgs(host, { cwd: '/work/one' }), [
    '--remote',
    'ws://127.0.0.1:3020/',
    '-C',
    '/work/one',
  ]);
});

test('builds a remote resume command without invoking a shell', () => {
  assert.deepEqual(buildCodexArgs(host, { threadId, cwd: '/work/one' }, 'CODEX_PANEL_REMOTE_TOKEN'), [
    'resume',
    '--remote',
    'ws://127.0.0.1:3020/',
    '--remote-auth-token-env',
    'CODEX_PANEL_REMOTE_TOKEN',
    '-C',
    '/work/one',
    threadId,
  ]);
});

test('uses the managed daemon socket for the local TUI', () => {
  assert.deepEqual(buildCodexArgs({ transport: 'proxy', socketPath: null }, { cwd: '/work/one' }), [
    '--remote',
    'unix://',
    '-C',
    '/work/one',
  ]);
});

test('uses a forwarded managed daemon socket for a remote TUI', () => {
  assert.deepEqual(buildCodexArgs({
    transport: 'proxy',
    socketPath: '/run/user/1000/codex-hosts/build-1.sock',
  }, { threadId }), [
    'resume',
    '--remote',
    'unix:///run/user/1000/codex-hosts/build-1.sock',
    threadId,
  ]);
});

test('rejects arbitrary thread identifiers and empty workspaces', () => {
  assert.throws(() => validateTerminalTarget({ threadId: '$(bad)' }), /UUID/);
  assert.throws(() => validateTerminalTarget({ cwd: '   ' }), /workspace/);
});

test('clamps browser terminal sizes', () => {
  assert.deepEqual(terminalSize(10, 500), { cols: 20, rows: 200 });
  assert.deepEqual(terminalSize('bad', null), { cols: 80, rows: 24 });
});
