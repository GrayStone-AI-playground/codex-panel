const storageKey = 'codex-panel-session-attention-v1';

// Read state belongs to one tab, not the daemon or all browser clients.
export class SessionAttention {
  constructor(storage, limit = 200) {
    this.storage = storage;
    this.limit = limit;
    try { this.records = new Map(JSON.parse(storage.getItem(storageKey) || '[]')); }
    catch { this.records = new Map(); }
  }
  key(hostId, threadId) { return JSON.stringify([hostId, threadId]); }
  get(hostId, threadId) { return this.records.get(this.key(hostId, threadId)); }
  save() {
    while (this.records.size > this.limit) this.records.delete(this.records.keys().next().value);
    try { this.storage.setItem(storageKey, JSON.stringify([...this.records])); } catch { /* Keep live tracking usable. */ }
  }
  follow(hostId, threadId) {
    const key = this.key(hostId, threadId);
    const record = this.records.get(key) || { unread: null, events: [] };
    this.records.delete(key);
    this.records.set(key, record);
    this.save();
  }
  event(hostId, method, params) {
    const record = this.get(hostId, params.threadId);
    if (!record) return false;
    let id, kind;
    if (method === 'item/completed' && params.item?.type === 'agentMessage' && params.item.text) {
      id = `reply:${params.turnId}:${params.item.id}`;
      kind = 'reply';
    } else if (method === 'turn/completed') {
      id = `turn:${params.turn?.id}`;
      kind = params.turn?.status === 'completed' ? 'done'
        : params.turn?.status === 'failed' ? 'failed'
          : params.turn?.status === 'interrupted' ? 'stopped' : null;
    }
    if (!kind || record.events.includes(id)) return false;
    record.events = [...record.events.slice(-19), id];
    record.unread = kind;
    this.save();
    return true;
  }
  read(hostId, threadId) {
    const record = this.get(hostId, threadId);
    if (!record?.unread) return false;
    record.unread = null;
    this.save();
    return true;
  }
}

export function sessionIndicators(status, unread, connected) {
  const flags = status?.activeFlags || [];
  const activity = !connected ? 'Unknown'
    : status?.type === 'active'
      ? flags.includes('waitingOnUserInput') || flags.includes('waitingOnApproval') ? 'Waiting' : 'Working'
      : status?.type === 'systemError' ? 'Error' : null;
  const attention = { reply: 'New reply', done: 'Done', failed: 'Failed', stopped: 'Stopped' }[unread] || null;
  return { activity, attention };
}
