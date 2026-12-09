import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { conversationIdentity } from '../public/ui-helpers.js';
import { asyncQuestions, questionClientId } from '../public/question-input.js';

const DEFAULT_MAX_STEERS = 500;
const DEFAULT_MAX_ACTIVITY = 10;
const MAX_ACTIVITY_TEXT = 16 * 1024;

function messageFingerprint(item) {
  const identity = conversationIdentity(item);
  return identity && createHash('sha256').update(identity).digest('hex');
}

function inputText(content = []) {
  return content
    .filter((entry) => entry?.type === 'text')
    .map((entry) => entry.text || '')
    .join('\n');
}

function sameInput(left = [], right = []) {
  return inputText(left) === inputText(right)
    && JSON.stringify(left.filter((entry) => entry.type !== 'text')) === JSON.stringify(right.filter((entry) => entry.type !== 'text'));
}

function tail(value, limit = MAX_ACTIVITY_TEXT) {
  const text = String(value || '');
  return text.length > limit ? `[earlier output truncated]\n${text.slice(-limit)}` : text;
}

function boundedItem(item) {
  const copy = structuredClone(item);
  for (const key of ['aggregatedOutput', 'output', 'result']) {
    if (typeof copy[key] === 'string') copy[key] = tail(copy[key]);
  }
  const encoded = JSON.stringify(copy);
  if (encoded.length <= MAX_ACTIVITY_TEXT) return copy;
  return {
    id: copy.id,
    type: copy.type,
    status: copy.status,
    tool: copy.tool,
    command: tail(copy.command, 4000),
    panelTruncated: true,
  };
}

function isActivityItem(item) {
  return item && !['userMessage', 'agentMessage', 'imageView', 'imageGeneration'].includes(item.type);
}

function previewLines(value, limit = 3) {
  return String(value || '').split(/\r?\n/).filter(Boolean).slice(-limit).join('\n');
}

function compactItem(item, threadId, turnId) {
  const compact = {
    id: item.id,
    type: item.type,
    status: item.status,
    tool: item.tool,
    command: tail(item.command, 2000),
    query: item.query,
    panelPreview: previewLines(tail(
      item.aggregatedOutput
      || [...(item.summary || []), ...(item.content || [])].join('\n')
      || item.output,
      2000,
    )),
    panelDetailAvailable: true,
    panelActivityRef: { threadId, turnId, itemId: item.id },
  };
  if (item.type === 'fileChange') {
    compact.changes = (item.changes || []).slice(0, 10).map((change) => ({
      path: change.path || change.file,
      kind: change.kind,
    }));
  }
  if (item.input !== undefined) compact.input = tail(
    typeof item.input === 'string' ? item.input : JSON.stringify(item.input),
    2000,
  );
  if (item.arguments !== undefined) compact.arguments = tail(
    typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments),
    2000,
  );
  return Object.fromEntries(Object.entries(compact).filter(([, value]) => value !== undefined));
}

function storedUserMessage(steer) {
  return {
    id: steer.nativeItemId || `panel-steer-${steer.id}`,
    type: 'userMessage',
    content: steer.input,
    panelSteer: true,
    ...(steer.clientId ? { clientId: steer.clientId } : {}),
    ...(steer.clientId?.startsWith('panel-question:') && !steer.nativeItemId
      ? { optimisticLabel: 'You · answer accepted; waiting for Codex' } : {}),
  };
}

function questionForSteer(steer, items) {
  if (steer.clientId) return items.find((item) => asyncQuestions(item).length && questionClientId(item) === steer.clientId);
  // Older Panel question replies did not persist clientId. Recover only an
  // unambiguous quoted reply from our question-send path, never ordinary prose.
  if (!steer.id.endsWith(':question')) return null;
  const text = inputText(steer.input);
  const matches = items.filter((item) => {
    const questions = asyncQuestions(item);
    let offset = 0;
    return questions.length && questions.every((question, index) => {
      const quote = `> ${question.question.replaceAll('\n', '\n> ')}\n\n`;
      const at = text.indexOf(quote, offset);
      if (at < 0 || (index === 0 && at !== 0)) return false;
      offset = at + quote.length;
      return text.slice(offset).trim().length > 0;
    });
  });
  return matches.length === 1 ? matches[0] : null;
}

export class ThreadHistoryOverlay {
  constructor({ stateFile, maxSteers = DEFAULT_MAX_STEERS, maxActivity = DEFAULT_MAX_ACTIVITY } = {}) {
    this.stateFile = stateFile;
    this.maxSteers = maxSteers;
    this.maxActivity = maxActivity;
    this.steers = [];
    this.activity = new Map();
    this.lastPreviewSent = new Map();
    this.positions = new Map();
    this.messageIdentities = new Map();
    this.sequence = 0;
  }

  async load() {
    if (!this.stateFile) return this;
    try {
      const parsed = JSON.parse(await readFile(this.stateFile, 'utf8'));
      this.steers = Array.isArray(parsed.steers) ? parsed.steers.slice(-this.maxSteers) : [];
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn(`Could not load Panel steer history: ${error.message}`);
    }
    return this;
  }

  async recordSteer({ hostId, threadId, turnId, input, operationId, clientId, knownItemIds = [] }) {
    if (!hostId || !threadId || !turnId || !Array.isArray(input)) return;
    const id = operationId || `${Date.now()}-${this.sequence += 1}`;
    const existing = this.steers.find((entry) => entry.hostId === hostId && entry.id === id);
    if (existing) return { id: `panel-steer-${id}`, afterItemIds: existing.afterItemIds || [],
      ...(existing.clientId?.startsWith('panel-question:') ? { item: storedUserMessage(existing) } : {}) };
    let afterItemIds = this.recordPosition(hostId, threadId, turnId, `panel-steer-${id}`);
    if (clientId?.startsWith('panel-question:')) {
      const questionId = clientId.slice('panel-question:'.length);
      if (!afterItemIds.includes(questionId)) afterItemIds = [questionId, ...afterItemIds];
    }
    const fingerprint = messageFingerprint({ type: 'userMessage', content: input });
    const native = (this.messageIdentities.get(`${hostId}\n${threadId}\n${turnId}`) || [])
      .find((entry) => entry.type === 'userMessage' && entry.fingerprint === fingerprint
        && !knownItemIds.includes(entry.id) && !this.steers.some((steer) => steer.hostId === hostId
          && steer.threadId === threadId && steer.turnId === turnId && steer.nativeItemId === entry.id));
    const record = { id, hostId, threadId, turnId, input, clientId, acceptedAt: Date.now(),
      afterItemIds: native ? this.recordPosition(hostId, threadId, turnId, native.id) : afterItemIds,
      nativeItemId: native?.id, sequence: ++this.sequence };
    this.steers.push(record);
    this.steers = this.steers.slice(-this.maxSteers);
    await this.persist();
    return { id: `panel-steer-${id}`, afterItemIds,
      ...(clientId?.startsWith('panel-question:') ? { item: storedUserMessage(record) } : {}) };
  }

  recordNotification(hostId, notification) {
    const { method, params = {} } = notification;
    const threadId = params.threadId;
    const turnId = params.turnId;
    const item = params.item;
    if (!hostId || !threadId || !turnId) return;
    const key = `${hostId}\n${threadId}`;
    const records = this.activity.get(key) || [];
    const afterItemIds = ['item/started', 'item/completed'].includes(method) && item?.id
      ? this.recordPosition(hostId, threadId, turnId, item.id) : [];
    const fingerprint = method === 'item/completed' && messageFingerprint(item);
    if (fingerprint) {
      const turnKey = `${key}\n${turnId}`;
      const identities = this.messageIdentities.get(turnKey) || [];
      const entry = { id: item.id, type: item.type, fingerprint };
      const index = identities.findIndex((candidate) => candidate.id === item.id);
      if (index < 0) identities.push(entry);
      else identities[index] = entry;
      this.messageIdentities.delete(turnKey);
      this.messageIdentities.set(turnKey, identities.slice(-128));
      while (this.messageIdentities.size > 500) this.messageIdentities.delete(this.messageIdentities.keys().next().value);
      if (item.type === 'userMessage' && !this.steers.some((steer) => steer.hostId === hostId
        && steer.threadId === threadId && steer.turnId === turnId && steer.nativeItemId === item.id)) {
        const steer = this.steers.find((candidate) => candidate.hostId === hostId
          && candidate.threadId === threadId && candidate.turnId === turnId
          && !candidate.nativeItemId && sameInput(candidate.input, item.content));
        if (steer) {
          steer.nativeItemId = item.id;
          steer.afterItemIds = afterItemIds;
          this.persist().catch((error) => console.warn(`Could not save native steer position: ${error.message}`));
        }
      }
    }

    if ((method === 'item/started' || method === 'item/completed') && isActivityItem(item)) {
      const index = records.findIndex((entry) => entry.turnId === turnId && entry.item.id === item.id);
      const current = index >= 0 ? records[index] : null;
      const record = {
        turnId,
        item: boundedItem(item),
        observedAt: current?.observedAt || Date.now(),
        sequence: current?.sequence || ++this.sequence,
        afterItemIds: current?.afterItemIds || afterItemIds,
      };
      if (index >= 0) records[index] = record;
      else records.push(record);
    } else if (method === 'item/commandExecution/outputDelta') {
      const record = records.find((entry) => entry.turnId === turnId && entry.item.id === params.itemId);
      if (record) record.item.aggregatedOutput = tail(`${record.item.aggregatedOutput || ''}${params.delta || ''}`);
    } else {
      return;
    }

    records.sort((a, b) => a.sequence - b.sequence);
    this.activity.set(key, records.slice(-this.maxActivity));
  }

  recordPosition(hostId, threadId, turnId, itemId) {
    const key = `${hostId}\n${threadId}\n${turnId}`;
    const ids = this.positions.get(key) || [];
    const index = ids.indexOf(itemId);
    if (index >= 0) return ids.slice(0, index);
    this.positions.delete(key);
    this.positions.set(key, [...ids, itemId].slice(-128));
    while (this.positions.size > 500) this.positions.delete(this.positions.keys().next().value);
    return [...ids];
  }

  compactNotification(hostId, notification) {
    const { method, params = {} } = notification;
    if (method === 'item/commandExecution/outputDelta') {
      const key = `${hostId}\n${params.threadId}\n${params.turnId}\n${params.itemId}`;
      const now = Date.now();
      if (now - (this.lastPreviewSent.get(key) || 0) < 500) return null;
      this.lastPreviewSent.set(key, now);
      const item = this.readActivity(hostId, params.threadId, params.turnId, params.itemId);
      return item ? {
        method: 'panel/item/activityPreview',
        params: {
          threadId: params.threadId,
          turnId: params.turnId,
          itemId: params.itemId,
          preview: compactItem(item, params.threadId, params.turnId).panelPreview || '',
        },
      } : null;
    }
    if (method === 'turn/completed' && params.turn) {
      return {
        ...notification,
        params: {
          ...params,
          turn: {
            ...params.turn,
            items: (params.turn.items || []).map((item) => (
              isActivityItem(item) ? compactItem(item, params.threadId, params.turn.id) : item
            )),
          },
        },
      };
    }
    if (!['item/started', 'item/completed'].includes(method) || !isActivityItem(params.item)) return notification;
    if (method === 'item/completed') {
      this.lastPreviewSent.delete(`${hostId}\n${params.threadId}\n${params.turnId}\n${params.item.id}`);
    }
    return {
      ...notification,
      params: {
        ...params,
        item: compactItem(params.item, params.threadId, params.turnId),
      },
    };
  }

  readActivity(hostId, threadId, turnId, itemId) {
    const record = (this.activity.get(`${hostId}\n${threadId}`) || []).find((entry) => (
      entry.turnId === turnId && entry.item.id === itemId
    ));
    if (!record) return null;
    return {
      ...structuredClone(record.item),
      panelDetailLoaded: true,
      panelActivityRef: { threadId, turnId, itemId },
    };
  }

  decorate(hostId, threadId, result) {
    if (!result || !Array.isArray(result.data)) return result;
    const copy = structuredClone(result);
    const activity = this.activity.get(`${hostId}\n${threadId}`) || [];

    for (const turn of copy.data) {
      const original = turn.items || [];
      const additions = [];
      const identities = [...(this.messageIdentities.get(`${hostId}\n${threadId}\n${turn.id}`) || [])];
      const aliases = new Map();
      for (const item of original) {
        const fingerprint = messageFingerprint(item);
        if (!fingerprint) continue;
        const matches = (entry) => entry.fingerprint === fingerprint;
        let index = identities.findIndex((entry) => entry.id === item.id && matches(entry));
        if (index < 0 && /^item-\d+$/.test(item.id)) {
          index = turn.itemsView === 'summary' && item.type === 'agentMessage'
            ? identities.findLastIndex(matches) : identities.findIndex(matches);
        }
        if (index >= 0) aliases.set(identities.splice(index, 1)[0].id, item.id);
      }

      for (const record of activity.filter((entry) => entry.turnId === turn.id)) {
        if (!original.some((item) => item.id === record.item.id)) {
          additions.push({
            at: record.observedAt,
            sequence: record.sequence,
            afterItemIds: record.afterItemIds,
            item: compactItem(record.item, threadId, record.turnId),
          });
        }
      }

      const existingAfterFirst = original.slice(1).filter((item) => item.type === 'userMessage');
      for (const steer of this.steers.filter((entry) => (
        entry.hostId === hostId && entry.threadId === threadId && entry.turnId === turn.id
      ))) {
        const question = questionForSteer(steer, original);
        const restored = question ? { ...steer, clientId: questionClientId(question) } : steer;
        const match = existingAfterFirst.findIndex((item) => sameInput(item.content, steer.input));
        if (match >= 0) {
          const native = existingAfterFirst.splice(match, 1)[0];
          if (!native.clientId && restored.clientId) native.clientId = restored.clientId;
          const nativeId = native.id;
          aliases.set(`panel-steer-${steer.id}`, nativeId);
          if (steer.nativeItemId) aliases.set(steer.nativeItemId, nativeId);
        } else {
          if (steer.nativeItemId) aliases.set(`panel-steer-${steer.id}`, steer.nativeItemId);
          additions.push({ at: steer.acceptedAt, sequence: steer.sequence,
            afterItemIds: question ? [question.id, ...(steer.afterItemIds || [])] : steer.afterItemIds,
            questionId: question?.id, item: storedUserMessage(restored) });
        }
      }

      additions.sort((a, b) => a.at - b.at || (a.sequence || 0) - (b.sequence || 0));
      const items = [...original];
      const observed = this.positions.get(`${hostId}\n${threadId}\n${turn.id}`) || [];
      for (const addition of additions) {
        const anchors = (addition.afterItemIds || []).map((id) => aliases.get(id) || id);
        const anchor = anchors.findLast((id) => items.some((item) => item.id === id));
        const observedIndex = observed.indexOf(addition.item.id);
        const next = observedIndex < 0 ? null : observed.slice(observedIndex + 1)
          .map((id) => aliases.get(id) || id).find((id) => items.some((item) => item.id === id));
        const finalIndex = items.findLastIndex((item) => item.type === 'agentMessage');
        const activeActivity = turn.status === 'inProgress' && isActivityItem(addition.item);
        const index = next ? items.findIndex((item) => item.id === next)
          : anchor ? items.findIndex((item) => item.id === anchor) + 1
          : finalIndex < 0 || activeActivity ? items.length : finalIndex;
        const questionIndex = addition.questionId ? items.findIndex((item) => item.id === addition.questionId) : -1;
        items.splice(Math.max(index, questionIndex + 1), 0, addition.item);
      }
      turn.items = items;
    }
    return copy;
  }

  async persist() {
    if (!this.stateFile) return;
    const contents = `${JSON.stringify({ steers: this.steers }, null, 2)}\n`;
    this.persistence = (this.persistence || Promise.resolve()).catch(() => {}).then(async () => {
      await mkdir(path.dirname(this.stateFile), { recursive: true });
      const temporary = `${this.stateFile}.${process.pid}.tmp`;
      await writeFile(temporary, contents, { mode: 0o600 });
      await rename(temporary, this.stateFile);
    });
    await this.persistence;
  }
}
