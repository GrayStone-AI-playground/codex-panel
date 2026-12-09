import { WebSocket, WebSocketServer } from 'ws';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeCommandExec } from './fake-command-exec.mjs';

function copy(value) {
  return structuredClone(value);
}

export class FakeCodexAppServer {
  constructor(fixture, hostFixture) {
    this.fixture = fixture;
    this.hostFixture = copy(hostFixture);
    this.failNextRename = false;
    this.failNextArchive = false;
    this.archived = new Set();
    this.imageTurns = [];
    this.imageReplyMode = 'accept';
    this.pendingImageSend = null;
    this.phase = 'initial';
    this.requests = [];
    this.initializedNotifications = 0;
    this.pendingTurnStart = null;
    this.pendingTurnSteer = null;
    this.holdThreadList = false;
    this.pendingThreadList = null;
    this.server = null;
  }

  async listen() {
    this.uploadDirectory = await mkdtemp(path.join(tmpdir(), 'panel-fake-host-'));
    this.server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    this.server.on('connection', (socket) => {
      socket.commandExec = new FakeCommandExec(this.uploadDirectory, (notification) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(notification));
      });
      socket.on('close', () => socket.commandExec.close());
      socket.on('message', (data) => this.handleMessage(socket, data));
    });
    await new Promise((resolve, reject) => {
      this.server.once('listening', resolve);
      this.server.once('error', reject);
    });
    const address = this.server.address();
    this.url = `ws://127.0.0.1:${address.port}`;
    return this;
  }

  handleMessage(socket, data) {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      socket.close(1003, 'invalid JSON');
      return;
    }

    if (message.method === 'initialized' && message.id == null) {
      this.initializedNotifications += 1;
      return;
    }
    if (message.id == null || typeof message.method !== 'string') return;
    this.requests.push(copy(message));

    if (message.method.startsWith('command/exec')) {
      socket.commandExec.rpc(message.method, message.params).then((result) => this.reply(socket, message.id, result))
        .catch((error) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: message.id, error: { code: -32601, message: error.message } }));
        });
      return;
    }

    try {
      if (['turn/start', 'turn/steer'].includes(message.method) && message.params?.input?.some((entry) => ['image', 'localImage'].includes(entry.type))) {
        this.assertThread(message.params.threadId);
        for (const image of message.params.input.filter((entry) => entry.type === 'image')) {
          if (image.url !== this.fixture.imagePrompt.url) throw new Error('Unexpected fixture image bytes');
        }
        for (const image of message.params.input.filter((entry) => entry.type === 'localImage')) {
          if (!image.path.startsWith(this.uploadDirectory + path.sep)
            || readFileSync(image.path).toString('base64') !== this.fixture.imagePrompt.url.split(',')[1]) throw new Error('Unexpected uploaded fixture image');
        }
        if (this.imageReplyMode === 'reject') throw new Error('Fixture image rejected');
        this.pendingImageSend = { socket, message };
        if (this.imageReplyMode !== 'hold') this.acceptImageSend();
        return;
      }
      if (message.method === 'thread/list' && this.holdThreadList) {
        this.holdThreadList = false;
        this.pendingThreadList = { socket, id: message.id, params: message.params };
        return;
      }
      if (message.method === 'turn/start') {
        this.deferTurnStart(socket, message);
        return;
      }
      if (message.method === 'turn/steer') {
        this.deferTurnSteer(socket, message);
        return;
      }
      this.reply(socket, message.id, this.rpc(message.method, message.params || {}));
    } catch (error) {
      socket.send(JSON.stringify({
        id: message.id,
        error: { code: -32601, message: error.message },
      }));
    }
  }

  rpc(method, params) {
    if (method === 'initialize') return copy(this.fixture.initializeResult);
    if (method === 'model/list') return { data: copy(this.fixture.models), nextCursor: null };
    if (method === 'thread/start') {
      const thread = { ...copy(this.hostFixture.thread), id: '019d0000-0000-7000-8000-000000009999',
        name: 'Fixture new image session', cwd: params.cwd || this.hostFixture.defaultCwd,
        status: { type: 'idle' }, historyNewestFirst: [] };
      this.hostFixture.otherWorkspaceThreads ||= [];
      this.hostFixture.otherWorkspaceThreads.push(thread);
      return { thread: { ...this.threadFor(thread.id), turns: [] }, model: this.fixture.models[0].model };
    }
    if (method === 'thread/list' || method === 'thread/loaded/list') {
      return { data: this.threadSummaries().filter((thread) => this.archived.has(thread.id) === Boolean(params.archived)), nextCursor: null };
    }
    if (method === 'thread/resume' || method === 'thread/read') {
      if (method === 'thread/resume' && this.archived.has(params.threadId)) throw new Error('Restore this fixture session before resuming');
      const thread = this.threadFor(params.threadId);
      return {
        thread: { ...thread, turns: params.excludeTurns ? [] : this.historyFor(params.threadId) },
        model: this.fixture.models[0].model,
        reasoningEffort: this.fixture.models[0].defaultReasoningEffort,
      };
    }
    if (method === 'thread/turns/list') {
      this.assertThread(params.threadId);
      return { data: [...copy(this.imageTurns.filter((entry) => entry.threadId === params.threadId).map((entry) => entry.turn)), ...this.historyFor(params.threadId)], nextCursor: null };
    }
    if (method === 'thread/archive' || method === 'thread/unarchive') {
      this.assertThread(params.threadId);
      if (this.failNextArchive) {
        this.failNextArchive = false;
        throw new Error('Fixture archive failed');
      }
      const archived = method === 'thread/archive';
      if (archived) this.archived.add(params.threadId);
      else this.archived.delete(params.threadId);
      this.broadcast(archived ? 'thread/archived' : 'thread/unarchived', { threadId: params.threadId });
      return archived ? {} : { thread: this.threadFor(params.threadId) };
    }
    if (method === 'thread/name/set') {
      this.assertThread(params.threadId);
      if (this.failNextRename) {
        this.failNextRename = false;
        throw new Error('Fixture rename failed');
      }
      const thread = [this.hostFixture.thread, ...(this.hostFixture.otherWorkspaceThreads || [])]
        .find((entry) => entry.id === params.threadId);
      thread.name = params.name;
      this.broadcast('thread/name/updated', { threadId: thread.id, threadName: thread.name });
      return {};
    }
    if (method === 'fs/readFile') {
      if (params.path === this.fixture.imageDisplay.path) return { dataBase64: this.fixture.imagePrompt.url.split(',')[1] };
      const image = this.hostFixture.newTurn?.image;
      if (!image || params.path !== image.path) throw new Error(`Unknown fixture image ${params.path}`);
      return { dataBase64: image.dataBase64 };
    }
    if (method === 'thread/unsubscribe') return { status: 'notLoaded' };
    throw new Error(`Fixture ${this.fixture.recordedAgainst.appServerVersion} has no reply for ${method}`);
  }

  currentThread() {
    const idle = ['completed', 'newCompleted'].includes(this.phase);
    return copy({
      ...this.hostFixture.thread,
      status: { type: idle ? 'idle' : this.hostFixture.thread.status.type },
    });
  }

  acceptImageSend() {
    const { socket, message } = this.pendingImageSend;
    this.pendingImageSend = null;
    const sequence = this.imageTurns.length;
    const turn = { id: message.params.expectedTurnId || `image-turn-${sequence}`, status: 'completed', items: [{
      id: `image-user-${sequence}`, type: 'userMessage', content: copy(message.params.input),
    }] };
    if (message.method === 'turn/steer') turn.items.unshift({ id: 'image-initial-user', type: 'userMessage',
      content: [{ type: 'text', text: this.fixture.imagePrompt.initialText }] });
    this.imageTurns.unshift({ threadId: message.params.threadId, turn });
    this.reply(socket, message.id, message.method === 'turn/start' ? { turn } : { turnId: turn.id });
    this.broadcast('item/started', { threadId: message.params.threadId, turnId: turn.id, item: turn.items.at(-1) });
    this.broadcast('turn/completed', { threadId: message.params.threadId, turn });
  }

  threadSummaries() {
    const others = (this.hostFixture.otherWorkspaceThreads || []).map(({ historyNewestFirst: _history, ...thread }) => thread);
    return [this.currentThread(), ...copy(others)];
  }

  threadFor(threadId) {
    if (threadId === this.hostFixture.thread.id) return this.currentThread();
    const record = (this.hostFixture.otherWorkspaceThreads || []).find((thread) => thread.id === threadId);
    if (!record) throw new Error(`Unknown fixture thread ${threadId}`);
    const { historyNewestFirst: _history, ...thread } = record;
    return copy(thread);
  }

  historyFor(threadId) {
    if (threadId === this.hostFixture.thread.id) return this.currentHistory();
    const record = (this.hostFixture.otherWorkspaceThreads || []).find((thread) => thread.id === threadId);
    if (!record) throw new Error(`Unknown fixture thread ${threadId}`);
    return copy(record.historyNewestFirst || []);
  }

  currentHistory() {
    if (this.phase === 'newActive') {
      return [this.newTurnSnapshot('inProgress'), ...copy(this.hostFixture.history.completedNewestFirst)];
    }
    if (this.phase === 'newCompleted') {
      return [this.newTurnSnapshot('completed'), ...copy(this.hostFixture.history.completedNewestFirst)];
    }
    const key = this.phase === 'completed' ? 'completedNewestFirst' : 'initialNewestFirst';
    return copy(this.hostFixture.history[key]);
  }

  inputText(params) {
    return (params.input || []).filter((entry) => entry.type === 'text').map((entry) => entry.text).join('\n');
  }

  newTurnSnapshot(status) {
    const fixture = this.hostFixture.newTurn;
    if (!fixture) throw new Error(`Host ${this.hostFixture.id} has no newTurn fixture`);
    return copy({
      id: fixture.turnId,
      status,
      items: status === 'completed'
        ? [fixture.userMessage, fixture.agentMessage, fixture.imageMessage]
        : [fixture.userMessage],
    });
  }

  assertThread(threadId) {
    this.threadFor(threadId);
  }

  reply(socket, id, result) {
    socket.send(JSON.stringify({ id, result }));
  }

  broadcast(method, params) {
    const body = JSON.stringify({ method, params });
    for (const socket of this.server.clients) {
      if (socket.readyState === WebSocket.OPEN) socket.send(body);
    }
  }

  startCommandActivity() {
    const { thread, liveTurn } = this.hostFixture;
    if (!liveTurn) throw new Error(`Host ${this.hostFixture.id} has no liveTurn fixture`);
    const started = {
      ...copy(liveTurn.command),
      status: 'inProgress',
      exitCode: null,
      aggregatedOutput: '',
    };
    const base = { threadId: thread.id, turnId: liveTurn.turnId };
    this.broadcast('item/started', { ...base, item: started });
    this.appendCommandOutput(liveTurn.commandOutputChunks[0]);
  }

  appendCommandOutput(delta = this.hostFixture.liveTurn?.commandOutputChunks?.[1]) {
    const { thread, liveTurn } = this.hostFixture;
    if (!liveTurn || !delta) throw new Error(`Host ${this.hostFixture.id} has no command output fixture`);
    this.broadcast('item/commandExecution/outputDelta', {
      threadId: thread.id,
      turnId: liveTurn.turnId,
      itemId: liveTurn.command.id,
      delta,
    });
  }

  finishCommandActivity() {
    const { thread, liveTurn } = this.hostFixture;
    if (!liveTurn) throw new Error(`Host ${this.hostFixture.id} has no liveTurn fixture`);
    const base = { threadId: thread.id, turnId: liveTurn.turnId };
    this.broadcast('item/completed', { ...base, item: copy(liveTurn.command) });
  }

  completeTurn() {
    const { thread, liveTurn } = this.hostFixture;
    if (!liveTurn) throw new Error(`Host ${this.hostFixture.id} has no liveTurn fixture`);
    this.phase = 'completed';
    const completedTurn = this.currentHistory()[0];
    const user = completedTurn.items.find((item) => item.type === 'userMessage');
    const fullTurn = {
      ...completedTurn,
      items: [copy(user), copy(liveTurn.command), copy(liveTurn.agentMessage)],
    };
    const base = { threadId: thread.id, turnId: liveTurn.turnId };
    const startedAgent = { ...copy(liveTurn.agentMessage), text: '' };
    this.broadcast('item/started', { ...base, item: startedAgent });
    this.broadcast('item/agentMessage/delta', {
      ...base,
      itemId: liveTurn.agentMessage.id,
      delta: liveTurn.agentMessage.text,
    });
    this.broadcast('item/completed', { ...base, item: copy(liveTurn.agentMessage) });
    this.broadcast('thread/status/changed', {
      threadId: thread.id,
      status: { type: 'idle' },
    });
    this.broadcast('turn/completed', { threadId: thread.id, turn: fullTurn });
  }

  deferTurnStart(socket, message) {
    const fixture = this.hostFixture.newTurn;
    this.assertThread(message.params?.threadId);
    if (!fixture || this.inputText(message.params || {}) !== fixture.text) {
      throw new Error('Unexpected fixture turn input');
    }
    if (this.pendingTurnStart) throw new Error('Fixture turn/start is already pending');
    this.pendingTurnStart = { socket, id: message.id };
  }

  deferTurnSteer(socket, message) {
    const expected = this.hostFixture.liveTurn?.steer?.text;
    this.assertThread(message.params?.threadId);
    if (!expected || this.inputText(message.params || {}) !== expected) {
      throw new Error('Unexpected fixture steer input');
    }
    if (this.pendingTurnSteer) throw new Error('Fixture turn/steer is already pending');
    this.pendingTurnSteer = { socket, id: message.id };
  }

  acceptTurnSteer() {
    if (!this.pendingTurnSteer) throw new Error('No pending fixture turn/steer');
    const { socket, id } = this.pendingTurnSteer;
    this.pendingTurnSteer = null;
    this.reply(socket, id, {});
  }

  acceptTurnStart() {
    if (!this.pendingTurnStart) throw new Error('No pending fixture turn/start');
    const { socket, id } = this.pendingTurnStart;
    this.pendingTurnStart = null;
    this.phase = 'newActive';
    const turn = this.newTurnSnapshot('inProgress');
    const threadId = this.hostFixture.thread.id;
    this.reply(socket, id, { turn: copy(turn) });
    this.broadcast('thread/status/changed', { threadId, status: { type: 'active' } });
    this.broadcast('turn/started', { threadId, turn: copy(turn) });
    this.broadcast('item/started', {
      threadId,
      turnId: turn.id,
      item: copy(this.hostFixture.newTurn.userMessage),
    });
  }

  completeNewTurn() {
    const fixture = this.hostFixture.newTurn;
    if (!fixture || this.phase !== 'newActive') throw new Error('No active fixture new turn');
    this.phase = 'newCompleted';
    const threadId = this.hostFixture.thread.id;
    const turn = this.newTurnSnapshot('completed');
    const base = { threadId, turnId: fixture.turnId };
    this.broadcast('item/started', { ...base, item: { ...copy(fixture.agentMessage), text: '' } });
    this.broadcast('item/agentMessage/delta', {
      ...base,
      itemId: fixture.agentMessage.id,
      delta: fixture.agentMessage.text,
    });
    this.broadcast('item/completed', { ...base, item: copy(fixture.agentMessage) });
    this.broadcast('thread/status/changed', { threadId, status: { type: 'idle' } });
    this.broadcast('turn/completed', { threadId, turn });
  }

  holdNextThreadList() {
    if (this.pendingThreadList) throw new Error('Fixture thread/list is already pending');
    this.holdThreadList = true;
  }

  releaseThreadList() {
    if (!this.pendingThreadList) throw new Error('No pending fixture thread/list');
    const { socket, id, params } = this.pendingThreadList;
    this.pendingThreadList = null;
    this.reply(socket, id, { data: this.threadSummaries().filter((thread) => this.archived.has(thread.id) === Boolean(params.archived)), nextCursor: null });
  }

  dropConnections() {
    for (const socket of this.server.clients) socket.terminate();
  }

  async close() {
    if (!this.server) return;
    for (const socket of this.server.clients) socket.terminate();
    await new Promise((resolve) => this.server.close(resolve));
    await rm(this.uploadDirectory, { recursive: true, force: true });
    this.server = null;
  }
}
