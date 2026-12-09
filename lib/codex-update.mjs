import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function runCommand(file, args) {
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout: 5 * 60 * 1000,
    maxBuffer: 1024 * 1024,
  });
  return `${stdout}${stderr}`.trim();
}

export function parseCodexVersion(value) {
  return String(value || '').match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] || null;
}

export function compareCodexVersions(left, right) {
  const leftParts = String(left || '').split(/[.-]/).slice(0, 3).map(Number);
  const rightParts = String(right || '').split(/[.-]/).slice(0, 3).map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] || 0) - (rightParts[index] || 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

function parseJsonObject(value) {
  for (const line of String(value || '').split(/\r?\n/).reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Try the next line; commands can print a warning before their JSON result.
    }
  }
  return {};
}

export class CodexUpdateManager {
  constructor({
    codexBinary,
    versionFile = path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'version.json'),
    managedService = 'codex-managed-app-server.service',
    run = runCommand,
    readText = (filename) => readFile(filename, 'utf8'),
  }) {
    this.codexBinary = codexBinary;
    this.versionFile = versionFile;
    this.managedService = managedService;
    this.run = run;
    this.readText = readText;
    this.action = null;
  }

  async status() {
    const [cliOutput, daemonOutput, versionText] = await Promise.all([
      this.run(this.codexBinary, ['--version']),
      this.run(this.codexBinary, ['app-server', 'daemon', 'version']).catch(() => '{}'),
      this.readText(this.versionFile).catch(() => '{}'),
    ]);
    const installedVersion = parseCodexVersion(cliOutput);
    const daemon = parseJsonObject(daemonOutput);
    const cached = parseJsonObject(versionText);
    const appServerVersion = parseCodexVersion(daemon.appServerVersion);
    const daemonRunning = daemon.status === 'running' && Boolean(appServerVersion);
    const latestVersion = parseCodexVersion(cached.latest_version);
    return {
      installedVersion,
      appServerVersion,
      daemonRunning,
      latestVersion,
      lastCheckedAt: cached.last_checked_at || null,
      updateAvailable: Boolean(
        installedVersion
        && latestVersion
        && compareCodexVersions(latestVersion, installedVersion) > 0
      ),
      restartNeeded: Boolean(installedVersion && appServerVersion && installedVersion !== appServerVersion),
      action: this.action,
    };
  }

  async update() {
    const output = await this.runAction('update', () => this.run(this.codexBinary, ['update']));
    return { output, status: await this.status() };
  }

  async restart() {
    const output = await this.runAction('restart', async () => {
      const output = [await this.run('/usr/bin/systemctl', ['--user', 'restart', this.managedService])];
      const daemon = parseJsonObject(await this.run(this.codexBinary, ['app-server', 'daemon', 'version']).catch(() => '{}'));
      if (daemon.status !== 'running' || !parseCodexVersion(daemon.appServerVersion)) {
        throw new Error('Codex App Server did not come back after restart');
      }
      return output.filter(Boolean).join('\n');
    });
    return { output, status: await this.status() };
  }

  async runAction(action, operation) {
    if (this.action) throw new Error(`Codex ${this.action} is already running`);
    this.action = action;
    try {
      return await operation();
    } finally {
      this.action = null;
    }
  }
}
