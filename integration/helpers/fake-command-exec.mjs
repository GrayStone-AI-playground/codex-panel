// Protocol shape: Codex 0.160.1, command/exec + write + outputDelta.
// Runs only the fixed Panel helper, in an isolated HOME; never a model call.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const helper = await readFile(new URL('../../scripts/upload-store.py', import.meta.url), 'utf8');

export class FakeCommandExec {
  constructor(directory, notify) {
    this.directory = directory;
    this.notify = notify;
    this.processes = new Map();
  }

  async rpc(method, params) {
    if (method === 'command/exec') {
      const [binary, unbuffered, flag, source, action] = params.command;
      if (binary !== 'python3' || unbuffered !== '-u' || flag !== '-c' || source !== helper
        || !['upload', 'status', 'pin', 'confirm', 'release', 'read'].includes(action)) throw new Error('Unexpected fixture command');
      return new Promise((resolve, reject) => {
        const child = spawn(binary, params.command.slice(1), { env: { ...process.env, HOME: this.directory }, stdio: 'pipe' });
        this.processes.set(params.processId || child.pid, child);
        let stdout = '', stderr = '';
        for (const stream of ['stdout', 'stderr']) child[stream].on('data', (data) => {
          if (params.streamStdoutStderr) this.notify({ method: 'command/exec/outputDelta', params: {
            processId: params.processId, stream, deltaBase64: data.toString('base64'), capReached: false,
          } });
          else if (stream === 'stdout') stdout += data;
          else stderr += data;
        });
        child.on('error', reject);
        child.on('close', (exitCode) => {
          this.processes.delete(params.processId || child.pid);
          resolve({ exitCode, stdout, stderr });
        });
        if (!params.streamStdin) child.stdin.end();
      });
    }
    const child = this.processes.get(params.processId);
    if (!child) throw new Error('Unknown fixture process');
    if (method === 'command/exec/terminate') { child.kill(); return {}; }
    if (method === 'command/exec/write') {
      if (params.deltaBase64) await new Promise((resolve, reject) => child.stdin.write(Buffer.from(params.deltaBase64, 'base64'), (error) => error ? reject(error) : resolve()));
      if (params.closeStdin) child.stdin.end();
      return {};
    }
    throw new Error(`Unexpected fixture method: ${method}`);
  }

  close() { for (const child of this.processes.values()) child.kill(); }
}
