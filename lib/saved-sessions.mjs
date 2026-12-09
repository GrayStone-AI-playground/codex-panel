import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const key = entry => JSON.stringify([entry.hostId, entry.id]);

function validateEntry(entry) {
  for (const field of ['hostId', 'id', 'title', 'cwd']) {
    if (typeof entry?.[field] !== 'string' || entry[field].length > 4096) throw new Error('Invalid saved session');
  }
  if (!entry.hostId || !entry.id) throw new Error('Missing saved session identity');
  return { hostId: entry.hostId, id: entry.id, title: entry.title, cwd: entry.cwd };
}

export class SavedSessions {
  constructor(stateFile, onChange = () => {}) {
    this.stateFile = stateFile;
    this.onChange = onChange;
    this.state = { version: 1, revision: 0, entries: [], removed: [] };
    this.pending = Promise.resolve();
  }

  async load() {
    try {
      const state = JSON.parse(await readFile(this.stateFile, 'utf8'));
      if (state.version !== 1 || !Number.isSafeInteger(state.revision) || !Array.isArray(state.entries)
        || !Array.isArray(state.removed) || state.removed.some(value => typeof value !== 'string')) {
        throw new Error('Invalid saved sessions state');
      }
      this.state = { ...state, entries: state.entries.map(validateEntry) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return this;
  }

  snapshot() {
    return { revision: this.state.revision, entries: structuredClone(this.state.entries) };
  }

  change(action, entries) {
    const operation = this.pending.then(async () => {
      if (!['add', 'remove', 'import', 'metadata'].includes(action) || !Array.isArray(entries) || entries.length > 1000) {
        throw new Error('Invalid saved sessions operation');
      }
      entries = entries.map(validateEntry);
      const next = structuredClone(this.state);
      const saved = new Map(next.entries.map(entry => [key(entry), entry]));
      const removed = new Set(next.removed);
      for (const entry of entries) {
        const id = key(entry);
        if (action === 'remove') {
          saved.delete(id);
          removed.add(id); // Older browser migrations must not restore a removed bookmark.
        } else if (action === 'add') {
          saved.set(id, entry);
          removed.delete(id);
        } else if (action === 'import') {
          if (!saved.has(id) && !removed.has(id)) saved.set(id, entry);
        } else if (saved.has(id)) saved.set(id, entry);
      }
      next.entries = [...saved.values()];
      next.removed = [...removed];
      if (JSON.stringify(next) === JSON.stringify(this.state)) return this.snapshot();
      next.revision += 1;
      await mkdir(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
      const temporary = `${this.stateFile}.tmp`;
      await writeFile(temporary, `${JSON.stringify(next)}\n`, { mode: 0o600 });
      await rename(temporary, this.stateFile);
      this.state = next;
      const snapshot = this.snapshot();
      this.onChange(snapshot);
      return snapshot;
    });
    this.pending = operation.catch(() => {});
    return operation;
  }
}
