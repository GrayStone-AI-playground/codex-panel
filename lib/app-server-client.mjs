import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { Duplex } from 'node:stream';
import WebSocket from 'ws';

const CONNECT_TIMEOUT_MS = 5000;
const RPC_TIMEOUT_MS = 30000;

export class AppServerClient extends EventEmitter {
  constructor(host, { codexBinary = '/usr/local/bin/codex', rpcTimeoutMs = RPC_TIMEOUT_MS } = {}) {
    super();
    this.host = host;
    this.codexBinary = codexBinary;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.socket = null;
    this.proxyProcess = null;
    this.connectPromise = null;
    this.initialized = false;
    this.nextId = 1;
    this.pending = new Map();
    this.serverRequests = new Map();
    this.shouldReconnect = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
  }

  status() {
    return {
      connected: this.socket?.readyState === WebSocket.OPEN,
      initialized: this.initialized,
    };
  }

  async connect() {
    this.shouldReconnect = true;
    if (this.initialized && this.socket?.readyState === WebSocket.OPEN) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = this.openAndInitialize()
      .catch((error) => {
        this.emitStatus('disconnected');
        this.scheduleReconnect();
        throw error;
      })
      .finally(() => {
        this.connectPromise = null;
      });
    return this.connectPromise;
  }

  async openAndInitialize() {
    this.emitStatus('connecting');
    const headers = {};
    if (this.host.tokenFile) {
      const token = (await readFile(this.host.tokenFile, 'utf8')).trim();
      headers.Authorization = `Bearer ${token}`;
    }

    const socket = this.host.transport === 'proxy'
      ? this.openProxySocket()
      : new WebSocket(this.host.url, { headers });
    this.socket = socket;

    await new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.terminate();
        reject(new Error(`Timed out connecting to ${this.connectionLabel()}`));
      }, CONNECT_TIMEOUT_MS);

      socket.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve();
      });
      socket.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      });
    });

    socket.on('message', (data) => this.handleMessage(data));
    socket.on('close', () => this.handleClose(socket));
    socket.on('error', (error) => this.emit('warning', error));

    try {
      await this.callRaw('initialize', {
        clientInfo: {
          name: 'codex_panel',
          title: 'Codex Panel',
          version: '0.1.0',
        },
        capabilities: null,
      });
      this.send({ method: 'initialized', params: {} });
      this.initialized = true;
      this.reconnectAttempt = 0;
      this.emitStatus('connected');
    } catch (error) {
      socket.close();
      this.stopProxy();
      throw error;
    }
  }

  openProxySocket() {
    const args = ['app-server', 'proxy'];
    if (this.host.socketPath) args.push('--sock', this.host.socketPath);
    const child = spawn(this.codexBinary, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proxyProcess = child;

    const stream = Duplex.from({
      readable: child.stdout,
      writable: child.stdin,
    });
    stream.setNoDelay = () => stream;
    stream.setTimeout = () => stream;
    stream.setKeepAlive = () => stream;

    child.once('error', (error) => stream.destroy(error));
    child.once('exit', (code, signal) => {
      if (this.proxyProcess === child) this.proxyProcess = null;
      if (!stream.destroyed) {
        const reason = signal ? `signal ${signal}` : `exit code ${String(code)}`;
        stream.destroy(new Error(`App Server proxy exited with ${reason}`));
      }
    });

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-8192);
      const lines = stderr.split(/\r?\n/);
      stderr = lines.pop() || '';
      for (const line of lines) {
        if (line.trim()) this.emit('warning', new Error(line.trim()));
      }
    });

    const socket = new WebSocket('ws://localhost/', {
      perMessageDeflate: false,
      createConnection: (_options, callback) => {
        queueMicrotask(() => {
          if (stream.destroyed) return;
          stream.emit('connect');
          callback?.();
        });
        return stream;
      },
    });
    socket.once('close', () => this.stopProxy(child));
    return socket;
  }

  connectionLabel() {
    if (this.host.transport !== 'proxy') return this.host.url;
    return this.host.socketPath || 'the managed App Server';
  }

  async rpc(method, params = {}, options = {}) {
    await this.connect();
    return this.callRaw(method, params, options);
  }

  callRaw(method, params = {}, { timeoutMs = this.rpcTimeoutMs } = {}) {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Host ${this.host.id} is not connected`));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        const error = new Error(`${method} timed out after ${Math.ceil(timeoutMs / 1000)} seconds`);
        error.code = 'RPC_TIMEOUT';
        error.method = method;
        reject(error);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timeout, method });
      try {
        this.send({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timeout);
        error.code = error.code || 'RPC_CONNECTION_CLOSED';
        error.method = method;
        reject(error);
      }
    });
  }

  respondToServerRequest(id, result) {
    if (!this.serverRequests.has(id)) {
      throw new Error(`Approval request ${String(id)} is no longer pending`);
    }
    this.send({ id, result: result ?? {} });
    this.serverRequests.delete(id);
  }

  rejectServerRequest(id, message = 'Rejected by user') {
    if (!this.serverRequests.has(id)) {
      throw new Error(`Approval request ${String(id)} is no longer pending`);
    }
    this.send({ id, error: { code: -32000, message } });
    this.serverRequests.delete(id);
  }

  send(message) {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error(`Host ${this.host.id} is not connected`);
    }
    this.socket.send(JSON.stringify(message));
  }

  handleMessage(data) {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      this.emit('warning', new Error(`Host ${this.host.id} sent invalid JSON`));
      return;
    }

    if (message.id != null && typeof message.method === 'string') {
      const request = {
        id: message.id,
        method: message.method,
        params: message.params ?? {},
      };
      this.serverRequests.set(message.id, request);
      this.emit('serverRequest', request);
      return;
    }

    if (message.id != null && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(pending.timeout);
      if (message.error) {
        const error = new Error(message.error.message || 'App Server RPC failed');
        error.code = message.error.code;
        error.data = message.error.data;
        pending.reject(error);
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method === 'string') {
      if (message.method === 'serverRequest/resolved') this.serverRequests.delete(message.params?.requestId);
      this.emit('notification', {
        method: message.method,
        params: message.params ?? {},
      });
    }
  }

  handleClose(socket) {
    if (this.socket !== socket) return;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      const error = new Error(`Connection to host ${this.host.id} closed during ${pending.method}`);
      error.code = 'RPC_CONNECTION_CLOSED';
      error.method = pending.method;
      pending.reject(error);
    }
    this.pending.clear();
    this.serverRequests.clear();
    this.socket = null;
    this.stopProxy();
    this.initialized = false;
    this.emitStatus('disconnected');
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (!this.shouldReconnect || this.reconnectTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** this.reconnectAttempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((error) => {
        this.emit('warning', error);
        this.scheduleReconnect();
      });
    }, delay);
  }

  emitStatus(state) {
    this.emit('status', { state, ...this.status() });
  }

  close() {
    this.shouldReconnect = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.socket?.close();
    this.stopProxy();
  }

  stopProxy(child = this.proxyProcess) {
    if (!child) return;
    if (this.proxyProcess === child) this.proxyProcess = null;
    child.stdin?.end();
    if (child.exitCode == null && child.signalCode == null) child.kill();
  }
}
