const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function terminalSize(cols, rows) {
  return {
    cols: clampInteger(cols, 80, 20, 400),
    rows: clampInteger(rows, 24, 8, 200),
  };
}

export function validateTerminalTarget({ threadId, cwd } = {}) {
  if (threadId != null && (typeof threadId !== 'string' || !UUID_PATTERN.test(threadId))) {
    throw new Error('Terminal thread id must be a UUID');
  }
  if (cwd != null && (typeof cwd !== 'string' || !cwd.trim() || cwd.length > 4096)) {
    throw new Error('Terminal workspace must be a non-empty path');
  }
  return {
    threadId: threadId || null,
    cwd: cwd?.trim() || null,
  };
}

export function buildCodexArgs(host, target, tokenEnvName = null) {
  const { threadId, cwd } = validateTerminalTarget(target);
  const remoteTarget = host.transport === 'proxy'
    ? host.socketPath ? `unix://${host.socketPath}` : 'unix://'
    : host.url;
  const remoteArgs = ['--remote', remoteTarget];
  if (tokenEnvName) remoteArgs.push('--remote-auth-token-env', tokenEnvName);
  if (cwd) remoteArgs.push('-C', cwd);

  return threadId
    ? ['resume', ...remoteArgs, threadId]
    : remoteArgs;
}

function clampInteger(value, fallback, minimum, maximum) {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(parsed)));
}
