import { randomUUID } from 'node:crypto';
import { readFile, statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { once } from 'node:events';

const helper = await readFile(new URL('../scripts/upload-store.py', import.meta.url), 'utf8');
export const UPLOAD_NOTE = '[Panel image storage: These attachments are temporary files on this Codex host. Originals expire after 30 days and may be removed earlier, oldest first, when the 5 GB upload cap is reached. Files used by pending/running prompts are protected. If this task needs an original long-term, copy it into the workspace and tell the user where; do not rely on this temporary path in future turns.]';
export const CHUNK_BYTES = 1024 * 1024;
const UPLOAD_TIMEOUT = 55 * 60 * 1000;

export async function panelDisk() {
  const disk = await statfs(homedir());
  return { total: disk.blocks * disk.bsize, free: disk.bavail * disk.bsize,
    diskUsed: (disk.blocks - disk.bfree) * disk.bsize };
}

export class UploadStore {
  constructor(client) {
    this.client = client;
    this.sessions = new Map();
    this.busyPins = new Set();
  }

  command(action, args, options = {}) {
    return this.client.rpc('command/exec', {
      command: ['python3', '-u', '-c', helper, action, JSON.stringify(args)],
      sandboxPolicy: { type: 'dangerFullAccess' },
      timeoutMs: 15000, outputBytesCap: 2 * 1024 * 1024,
      ...options,
    }, { timeoutMs: options.timeoutMs ? options.timeoutMs + 5000 : 20000 });
  }

  async run(action, args = {}) {
    const result = await this.command(action, args);
    if (result.exitCode !== 0) throw new Error(result.stderr?.trim() || 'Image storage helper failed. This host needs Python 3 and command/exec support.');
    return JSON.parse(result.stdout);
  }

  async begin(files) {
    if (!Array.isArray(files) || !files.length || files.length > 20) throw new Error('Attach up to 20 images per prompt.');
    const types = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    if (files.some((f) => !types.includes(f.type) || !Number.isSafeInteger(f.size) || f.size <= 0)) throw new Error('Invalid image upload.');
    const total = files.reduce((sum, f) => sum + f.size, 0);
    if (total > 500 * 1024 * 1024) throw new Error('Images must total 500 MB or less.');
    if (this.sessions.size >= 8) throw new Error('Too many simultaneous uploads on this host.');
    const id = randomUUID().replaceAll('-', '');
    const processId = `panel-upload-${id}`;
    const session = { processId, total, received: 0, busy: false, output: '', error: '', id };
    this.sessions.set(id, session);
    let readyResolve, readyReject;
    const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const listener = ({ method, params }) => {
      if (method !== 'command/exec/outputDelta' || params.processId !== processId) return;
      const data = Buffer.from(params.deltaBase64, 'base64').toString('utf8');
      if (params.stream === 'stderr') session.error = (session.error + data).slice(-4096);
      else {
        session.output += data;
        if (session.output.includes('\n')) readyResolve();
      }
    };
    this.client.on('notification', listener);
    session.done = this.command('upload', { id, files: files.map(({ size, type }) => ({ size, type })) }, {
      processId, streamStdin: true, streamStdoutStderr: true, timeoutMs: UPLOAD_TIMEOUT,
    }).then((result) => {
      if (result.exitCode !== 0) throw new Error(session.error.trim() || 'Image upload failed');
      const lines = session.output.trim().split('\n').map((line) => JSON.parse(line));
      return lines.at(-1);
    }).catch((error) => {
      session.failure = error;
      readyReject(error);
      throw error;
    }).finally(() => {
      this.client.off('notification', listener);
      clearTimeout(session.timer);
      this.sessions.delete(id);
    });
    session.done.catch(() => {});
    session.timer = setTimeout(() => this.abort(id).catch(() => {}), UPLOAD_TIMEOUT);
    session.timer.unref();
    const readyTimer = setTimeout(() => readyReject(new Error('Image upload did not start in time')), 20000);
    try { await ready; } catch (error) { await this.abort(id); throw error; }
    finally { clearTimeout(readyTimer); }
    return { id, chunkBytes: CHUNK_BYTES };
  }

  async chunk(id, offset, data) {
    const session = this.sessions.get(id);
    if (!session) throw new Error('Upload disconnected or expired; please retry.');
    if (session.failure) throw session.failure;
    if (session.busy || offset !== session.received || !data.length || data.length > CHUNK_BYTES
      || session.received + data.length > session.total) throw new Error('Invalid upload chunk or offset');
    session.busy = true;
    try {
      await this.client.rpc('command/exec/write', { processId: session.processId, deltaBase64: data.toString('base64') });
      session.received += data.length;
      return { received: session.received };
    } finally { session.busy = false; }
  }

  async finish(id) {
    const session = this.sessions.get(id);
    if (!session || session.busy || session.received !== session.total) throw new Error('Upload is incomplete');
    session.busy = true;
    await this.client.rpc('command/exec/write', { processId: session.processId, closeStdin: true });
    const result = await session.done;
    return { ...result, note: UPLOAD_NOTE };
  }

  async abort(id) {
    const session = this.sessions.get(id);
    if (session) await this.client.rpc('command/exec/terminate', { processId: session.processId }).catch(() => {});
  }

  async pin(id, threadId, input) {
    this.busyPins.add(id);
    try {
      if (!input.some((part) => part.type === 'text' && part.text === UPLOAD_NOTE)) throw new Error('Missing temporary image storage note');
      await this.run('pin', { id, threadId, paths: input.filter((part) => part.type === 'localImage').map((part) => part.path) });
    } catch (error) { this.busyPins.delete(id); throw error; }
  }

  async sent(id, error, turnId = null) {
    try {
      if (!error) await this.run('confirm', { id, turnId });
      else if (!['RPC_TIMEOUT', 'RPC_CONNECTION_CLOSED'].includes(error.code)) await this.run('release', { id });
    } finally { this.busyPins.delete(id); }
  }

  async status() {
    const status = await this.run('status');
    // After restart/disconnect, use daemon state, never the absence of a browser tab.
    for (const pin of status.pins) {
      if (!pin.confirmed || this.busyPins.has(pin.id)) continue;
      try {
        const { thread } = await this.client.rpc('thread/read', { threadId: pin.threadId, includeTurns: false }, { timeoutMs: 5000 });
        let completed = thread.status?.type === 'idle';
        if (thread.status?.type === 'notLoaded' && pin.turnId) {
          const { data } = await this.client.rpc('thread/turns/list', {
            threadId: pin.threadId, limit: 1, sortDirection: 'desc', itemsView: 'summary',
          }, { timeoutMs: 5000 });
          completed = data?.some((turn) => turn.id === pin.turnId && ['completed', 'failed', 'interrupted'].includes(turn.status));
        }
        if (completed) await this.run('release', { id: pin.id });
      } catch { /* Unknown daemon state keeps the original protected. */ }
    }
    return status.pins.some((pin) => pin.confirmed) ? this.run('status') : status;
  }

  static reference(filename) {
    const match = /\/codex-panel\/uploads-v1\/([a-f0-9]{32})\/(\d+)\.(png|jpg|webp|gif)$/.exec(filename || '');
    return match ? { id: match[1], index: Number(match[2]) } : null;
  }

  async serve(reference, response) {
    const info = await this.run('read', { ...reference, length: 0 });
    response.writeHead(200, { 'Content-Type': info.type, 'Content-Length': info.size,
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    for (let offset = 0; offset < info.size; offset += CHUNK_BYTES) {
      if (response.destroyed) return;
      const chunk = await this.run('read', { ...reference, offset, length: CHUNK_BYTES });
      if (!response.write(Buffer.from(chunk.dataBase64, 'base64'))) {
        const closed = new AbortController();
        const onClose = () => closed.abort();
        response.once('close', onClose);
        try { await once(response, 'drain', { signal: closed.signal }); }
        catch (error) { if (!response.destroyed) throw error; return; }
        finally { response.off('close', onClose); }
      }
    }
    response.end();
  }
}
