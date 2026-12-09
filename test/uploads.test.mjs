import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, mkdir, writeFile, rm, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { UploadStore, UPLOAD_NOTE } from '../lib/uploads.mjs';
import { FakeCommandExec } from '../integration/helpers/fake-command-exec.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const GiB = 1024 ** 3;

async function setup(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-upload-unit-'));
  const client = new EventEmitter();
  const commands = new FakeCommandExec(directory, (event) => client.emit('notification', event));
  client.rpc = (method, params) => method === 'thread/read'
    ? Promise.resolve({ thread: { status: { type: client.threadStatus || 'active' } } }) : commands.rpc(method, params);
  const store = new UploadStore(client);
  t.after(async () => { commands.close(); await rm(directory, { recursive: true, force: true }); });
  const root = path.join(directory, '.local/share/codex-panel/uploads-v1');
  const seed = async (id, changes = {}) => {
    const folder = path.join(root, id);
    await mkdir(folder, { recursive: true });
    const now = Date.now() / 1000;
    const record = { id, files: [{ size: png.length, type: 'image/png' }], size: png.length, written: png.length,
      state: 'retained', created: now, touched: now, ...changes };
    await writeFile(path.join(folder, 'manifest.json'), JSON.stringify(record));
    await writeFile(path.join(folder, '0.png'), png);
    return folder;
  };
  return { directory, root, store, client, seed };
}

test('uploads binary chunks to the owning host; pins survive reconnect and idle releases confirmed sends', async (t) => {
  const { store, root, client } = await setup(t);
  const upload = await store.begin([{ size: png.length, type: 'image/png' }]);
  await assert.rejects(store.chunk(upload.id, 1, png), /offset/);
  await assert.rejects(store.finish(upload.id), /incomplete/);
  await store.chunk(upload.id, 0, png);
  const result = await store.finish(upload.id);
  assert.equal(result.note, UPLOAD_NOTE);
  assert.deepEqual(await readFile(result.images[0].path), png);
  assert.ok(result.images[0].path.startsWith(root));
  await store.pin(upload.id, 'thread1', [...result.images, { type: 'text', text: result.note }]);
  assert.equal((await store.status()).protected, png.length);
  const restarted = new UploadStore(client);
  client.threadStatus = 'idle';
  assert.equal((await restarted.status()).pins.length, 1, 'uncertain send stays protected even while daemon idle');
  await store.sent(upload.id);
  assert.equal((await restarted.status()).protected, 0);
  assert.equal((await restarted.status()).pins.length, 0);
});

test('oldest eligible originals rotate before expiry, while pinned originals survive', async (t) => {
  const { store, seed } = await setup(t);
  const old = await seed('a'.repeat(32), { size: 2 * GiB, written: 2 * GiB, created: Date.now() / 1000 - 100 });
  const pinned = await seed('b'.repeat(32), { size: 3 * GiB, written: 3 * GiB, state: 'pinned', threadId: 'busy' });
  const upload = await store.begin([{ size: png.length, type: 'image/png' }]);
  await store.chunk(upload.id, 0, png);
  await store.finish(upload.id);
  await assert.rejects(stat(old), { code: 'ENOENT' });
  assert.ok(await stat(pinned));
  assert.equal((await store.status()).used, 3 * GiB + png.length);
});

test('30 day expiry and abandoned transfers remove only owned files', async (t) => {
  const { store, seed, directory } = await setup(t);
  const expired = await seed('a'.repeat(32), { created: Date.now() / 1000 - 31 * 86400 });
  const abandoned = await seed('b'.repeat(32), { state: 'uploading', touched: Date.now() / 1000 - 3601 });
  const pinned = await seed('c'.repeat(32), { state: 'pinned', threadId: 'busy', created: 1, touched: 1 });
  const unrelated = path.join(directory, 'workspace.png');
  await writeFile(unrelated, png);
  const status = await store.status();
  assert.equal(status.used, png.length);
  await assert.rejects(stat(expired), { code: 'ENOENT' });
  await assert.rejects(stat(abandoned), { code: 'ENOENT' });
  assert.ok(await stat(pinned));
  assert.deepEqual(await readFile(unrelated), png);
});

test('full protected store refuses uploads and reservations count toward the cap', async (t) => {
  const { store, seed } = await setup(t);
  await seed('a'.repeat(32), { state: 'pinned', threadId: 'busy', size: 5 * GiB, written: 5 * GiB });
  await assert.rejects(store.begin([{ size: png.length, type: 'image/png' }]), /protected/);
  await assert.rejects(store.begin(Array(21).fill({ size: 1, type: 'image/png' })), /20 images/);
  await assert.rejects(store.begin([{ size: 500 * 1024 ** 2 + 1, type: 'image/png' }]), /500 MB/);
});

test('symlinked store and image files are not followed for reads or cleanup', async (t) => {
  const { store, seed, directory } = await setup(t);
  const folder = await seed('a'.repeat(32));
  const target = path.join(directory, 'workspace.png');
  await writeFile(target, png);
  await rm(path.join(folder, '0.png'));
  await symlink(target, path.join(folder, '0.png'));
  await assert.rejects(store.run('read', { id: 'a'.repeat(32), index: 0, length: 10 }), /Unsafe/);
  assert.deepEqual(await readFile(target), png);
});

test('simultaneous transfers reserve their entire size before any bytes arrive', async (t) => {
  const { store, seed } = await setup(t);
  await seed('a'.repeat(32), { state: 'pinned', threadId: 'busy', size: 4 * GiB, written: 4 * GiB });
  const files = [{ size: 500 * 1024 ** 2, type: 'image/png' }];
  const uploads = await Promise.all([store.begin(files), store.begin(files)]);
  assert.equal((await store.status()).used, 4 * GiB + 1000 * 1024 ** 2);
  await assert.rejects(store.begin([{ size: 25 * 1024 ** 2, type: 'image/png' }]), /protected/);
  for (const upload of uploads) await store.abort(upload.id);
});

test('unloaded thread requires completed-turn evidence before unpinning', async (t) => {
  const { store, seed, client } = await setup(t);
  await seed('a'.repeat(32), { state: 'pinned', threadId: 'thread', turnId: 'turn', confirmed: true });
  client.threadStatus = 'notLoaded';
  const rpc = client.rpc;
  let turnStatus = 'inProgress';
  client.rpc = (method, params) => method === 'thread/turns/list'
    ? Promise.resolve({ data: [{ id: 'turn', status: turnStatus }] }) : rpc(method, params);
  assert.equal((await store.status()).protected, png.length);
  turnStatus = 'completed';
  assert.equal((await store.status()).protected, 0);
});

test('low free space reserves room for concurrent uploads', async (t) => {
  const { directory } = await setup(t);
  const source = await readFile(new URL('../scripts/upload-store.py', import.meta.url), 'utf8');
  const probe = source.split('if __name__ ==')[0] + `\nROOT.mkdir(parents=True)\nshutil.disk_usage = lambda _: type('Disk', (), {'free': RESERVE + 100})()\ncleanup([{'id': 'x', 'size': 80, 'written': 0, 'state': 'uploading', 'created': time.time(), 'touched': time.time()}], 50)\n`;
  await assert.rejects(promisify(execFile)('python3', ['-c', probe], { env: { ...process.env, HOME: directory } }), /5 GB free/);
});
