import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { AppServerClient } from '../lib/app-server-client.mjs';

test('initializes once and forwards JSON-RPC calls', async (context) => {
  const server = new WebSocketServer({ port: 0 });
  context.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  const received = [];

  server.on('connection', (socket) => {
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      received.push(message);
      if (message.method === 'initialize') {
        socket.send(JSON.stringify({ id: message.id, result: { userAgent: 'test' } }));
      }
      if (message.method === 'model/list') {
        socket.send(JSON.stringify({ id: message.id, result: { data: [{ model: 'dynamic-model' }] } }));
      }
    });
  });

  const client = new AppServerClient({
    id: 'test',
    url: `ws://127.0.0.1:${address.port}`,
    tokenFile: null,
  });
  context.after(() => client.close());

  const result = await client.rpc('model/list', {});
  assert.equal(result.data[0].model, 'dynamic-model');
  assert.equal(received.filter((message) => message.method === 'initialize').length, 1);
  assert.equal(received.some((message) => message.method === 'initialized' && message.id == null), true);
});

test('relays and answers server-initiated requests', async (context) => {
  const server = new WebSocketServer({ port: 0 });
  context.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  let remoteSocket;

  server.on('connection', (socket) => {
    remoteSocket = socket;
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.method === 'initialize') {
        socket.send(JSON.stringify({ id: message.id, result: {} }));
      }
    });
  });

  const client = new AppServerClient({ id: 'test', url: `ws://127.0.0.1:${address.port}`, tokenFile: null });
  context.after(() => client.close());
  await client.connect();

  const requestPromise = once(client, 'serverRequest');
  remoteSocket.send(JSON.stringify({
    id: 'approval-1',
    method: 'item/commandExecution/requestApproval',
    params: { command: 'true' },
  }));
  const [request] = await requestPromise;
  assert.equal(request.id, 'approval-1');

  const responsePromise = new Promise((resolve) => {
    remoteSocket.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.id === 'approval-1' && message.result) resolve(message);
    });
  });
  client.respondToServerRequest(request.id, { decision: 'accept' });
  const response = await responsePromise;
  assert.deepEqual(response.result, { decision: 'accept' });
});

test('rejects an RPC when an open connection never answers', async (context) => {
  const server = new WebSocketServer({ port: 0 });
  context.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();

  server.on('connection', (socket) => {
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.method === 'initialize') socket.send(JSON.stringify({ id: message.id, result: {} }));
    });
  });

  const client = new AppServerClient(
    { id: 'test', url: `ws://127.0.0.1:${address.port}`, tokenFile: null },
    { rpcTimeoutMs: 25 },
  );
  context.after(() => client.close());
  await assert.rejects(() => client.rpc('model/list', {}), { code: 'RPC_TIMEOUT' });
  assert.equal(client.pending.size, 0);
});

test('marks a connection reset while an RPC is pending', async (context) => {
  const server = new WebSocketServer({ port: 0 });
  context.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();

  server.on('connection', (socket) => {
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.method === 'initialize') socket.send(JSON.stringify({ id: message.id, result: {} }));
      if (message.method === 'turn/start') socket.close();
    });
  });

  const client = new AppServerClient({ id: 'test', url: `ws://127.0.0.1:${address.port}`, tokenFile: null });
  context.after(() => client.close());
  await assert.rejects(() => client.rpc('turn/start', {}), { code: 'RPC_CONNECTION_CLOSED', method: 'turn/start' });
});
