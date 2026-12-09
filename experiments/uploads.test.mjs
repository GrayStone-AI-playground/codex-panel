import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { deflateSync } from 'node:zlib';
import test from 'node:test';
import { AppServerClient } from '../lib/app-server-client.mjs';
import { UploadStore, CHUNK_BYTES } from '../lib/uploads.mjs';
import { unusedPort, stopPanel } from '../integration/helpers/panel-harness.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/uploads-0.160.1.json', import.meta.url)));
const binary = process.env.CODEX_UPLOAD_TEST_BINARY || 'codex';
const { stdout } = await promisify(execFile)(binary, ['--version']);
assert.equal(stdout.trim(), `codex-cli ${fixture.recordedAgainst.codexCliVersion}`, 'Review the versioned upload fixture before testing a different daemon');

function png() {
  const chunk = (name, data) => {
    const content = Buffer.concat([Buffer.from(name), data]);
    let crc = 0xffffffff;
    for (const byte of content) {
      crc ^= byte;
      for (let n = 0; n < 8; n++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([size, content, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(3000); header.writeUInt32BE(2, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((3000 * 3 + 1) * 2))), chunk('IEND', Buffer.alloc(0))]);
}

test('real 0.160.1: 500 MiB / 20 files, localImage processing, and history without originals', { timeout: 180000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-upload-protocol-'));
  const codexHome = path.join(directory, 'codex');
  await mkdir(codexHome);
  let child, client;
  const requests = [];
  const model = createServer(async (req, res) => {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) { res.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    requests.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    const item = { type: 'message', role: 'assistant', id: 'image-fixture-reply', phase: 'final_answer',
      content: [{ type: 'output_text', text: fixture.finalText, annotations: [] }] };
    emit('response.created', { response: { id: 'image-fixture', status: 'in_progress', output: [] } });
    emit('response.output_item.added', { output_index: 0, item });
    emit('response.output_item.done', { output_index: 0, item });
    emit('response.completed', { response: { id: 'image-fixture', status: 'completed', output: [item],
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } });
    res.end();
  });
  t.after(async () => {
    client?.close();
    await stopPanel({ child });
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${await unusedPort()}`;
  const args = ['app-server', '--listen', url];
  for (const config of ['model_provider="upload_fixture"', `model="${fixture.model}"`,
    'model_providers.upload_fixture.name="Local upload fixture"',
    `model_providers.upload_fixture.base_url="http://127.0.0.1:${model.address().port}/v1"`,
    'model_providers.upload_fixture.wire_api="responses"', 'model_providers.upload_fixture.requires_openai_auth=false',
    'model_providers.upload_fixture.supports_websockets=false', 'check_for_update_on_startup=false', 'web_search="disabled"']) args.push('-c', config);
  child = spawn(binary, args, { cwd: directory, env: { PATH: process.env.PATH, HOME: directory, CODEX_HOME: codexHome }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (data) => { log += data; });
  child.stderr.on('data', (data) => { log += data; });
  const deadline = Date.now() + 10000;
  while (!log.includes('listening on:')) {
    if (Date.now() > deadline || child.exitCode != null) throw new Error(log);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  client = new AppServerClient({ id: 'isolated', transport: 'websocket', url });
  await client.connect();
  const store = new UploadStore(client);
  const upload = await store.begin(Array.from({ length: fixture.imageCount }, () => ({ size: fixture.fileBytes, type: 'image/png' })));
  const first = Buffer.alloc(CHUNK_BYTES);
  png().copy(first);
  const rest = Buffer.alloc(CHUNK_BYTES);
  let offset = 0;
  for (let i = 0; i < fixture.imageCount; i++) {
    for (let start = 0; start < fixture.fileBytes; start += CHUNK_BYTES) {
      await store.chunk(upload.id, offset, start === 0 ? first : rest);
      offset += CHUNK_BYTES;
    }
  }
  const result = await store.finish(upload.id);
  assert.equal(offset, 500 * 1024 * 1024);
  for (const image of result.images) assert.equal((await stat(image.path)).size, fixture.fileBytes);
  assert.equal((await store.status()).used, offset);
  const { thread } = await client.rpc('thread/start', { cwd: directory, model: fixture.model, modelProvider: 'upload_fixture', approvalPolicy: 'never', sandbox: 'read-only' });
  const input = [...result.images, { type: 'text', text: result.note, text_elements: [] }];
  await store.pin(upload.id, thread.id, input);
  const completed = new Promise((resolve) => {
    const listen = (event) => {
      if (event.method === 'turn/completed' && event.params.threadId === thread.id) { client.off('notification', listen); resolve(event.params.turn); }
    };
    client.on('notification', listen);
  });
  await client.rpc('turn/start', { threadId: thread.id, input }, { timeoutMs: 60000 });
  await store.sent(upload.id);
  assert.equal((await completed).status, 'completed');
  assert.equal(requests.length, 1);
  const images = requests[0].input.flatMap((item) => item.content || []).filter((item) => item.type === 'input_image');
  assert.equal(images.length, 20);
  assert.ok(images.every((image) => image.image_url.length < 100000), 'Daemon resizes the synthetic large inputs before inference');
  assert.ok(JSON.stringify(requests[0]).includes('Originals expire after 30 days'));
  const status = await store.status();
  assert.equal(status.protected, 0);
  // Exact, temporary test-owned directory only. No real user uploads are deleted.
  await rm(path.dirname(result.images[0].path), { recursive: true });
  await client.rpc('thread/unsubscribe', { threadId: thread.id });
  const resumed = await client.rpc('thread/resume', { threadId: thread.id });
  assert.ok(resumed.thread.turns.some((turn) => turn.items.some((item) => item.type === 'userMessage')));
  t.diagnostic(`Transferred ${offset} bytes; model request ${JSON.stringify(requests[0]).length} characters; resumed history after removing only fixture originals.`);
});
