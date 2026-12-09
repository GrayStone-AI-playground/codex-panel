import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

function isLoopback(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

export function validateHost(host) {
  if (!host || typeof host !== 'object') {
    throw new Error('Each host must be an object');
  }

  for (const key of ['id', 'label']) {
    if (typeof host[key] !== 'string' || !host[key].trim()) {
      throw new Error(`Host ${key} must be a non-empty string`);
    }
  }

  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(host.id)) {
    throw new Error(`Invalid host id: ${host.id}`);
  }

  const transport = host.transport || (host.url ? 'websocket' : null);
  if (!['proxy', 'websocket'].includes(transport)) {
    throw new Error(`Host ${host.id} transport must be proxy or websocket`);
  }

  let url = null;
  let socketPath = null;
  if (transport === 'websocket') {
    if (typeof host.url !== 'string' || !host.url.trim()) {
      throw new Error(`Host ${host.id} url must be a non-empty string`);
    }
    url = new URL(host.url);
    if (!['ws:', 'wss:'].includes(url.protocol)) {
      throw new Error(`Host ${host.id} must use ws:// or wss://`);
    }
    if (url.protocol === 'ws:' && !isLoopback(url.hostname)) {
      throw new Error(`Host ${host.id} uses plain WebSocket on a non-loopback address`);
    }
  } else if (host.socketPath != null) {
    if (typeof host.socketPath !== 'string' || !path.isAbsolute(host.socketPath)) {
      throw new Error(`Host ${host.id} socketPath must be an absolute path`);
    }
    socketPath = path.normalize(host.socketPath);
  }

  if (host.defaultCwd != null && typeof host.defaultCwd !== 'string') {
    throw new Error(`Host ${host.id} defaultCwd must be a string`);
  }
  if (host.tokenFile != null && typeof host.tokenFile !== 'string') {
    throw new Error(`Host ${host.id} tokenFile must be a string`);
  }
  if (transport === 'proxy' && host.tokenFile != null) {
    throw new Error(`Host ${host.id} cannot use tokenFile with proxy transport`);
  }

  return {
    id: host.id,
    label: host.label,
    transport,
    url: url?.toString() || null,
    socketPath,
    defaultCwd: host.defaultCwd || null,
    tokenFile: host.tokenFile || null,
  };
}

export async function loadHosts(configPath) {
  const resolved = path.resolve(configPath);
  const raw = JSON.parse(await readFile(resolved, 'utf8'));
  if (!Array.isArray(raw.hosts) || raw.hosts.length === 0) {
    throw new Error(`No hosts configured in ${resolved}`);
  }

  const hosts = raw.hosts.map(validateHost);
  const ids = new Set();
  for (const host of hosts) {
    if (ids.has(host.id)) {
      throw new Error(`Duplicate host id: ${host.id}`);
    }
    ids.add(host.id);
  }
  return hosts;
}

export async function discoverSocketHosts(directory, { reservedIds = new Set(), readDirectory = readdir } = {}) {
  let entries;
  try {
    entries = await readDirectory(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  const hosts = [];
  for (const entry of entries) {
    if (!entry.isSocket() || !entry.name.endsWith('.sock')) continue;
    const id = entry.name.slice(0, -5);
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(id) || reservedIds.has(id)) continue;
    hosts.push(validateHost({
      id,
      label: id,
      transport: 'proxy',
      socketPath: path.join(directory, entry.name),
    }));
  }
  return hosts.sort((left, right) => left.id.localeCompare(right.id));
}
