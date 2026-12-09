import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SavedSessions } from '../lib/saved-sessions.mjs';

const entry = (id, hostId = 'host') => ({ hostId, id, title: `Session ${id}`, cwd: '/workspace' });
async function setup(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'saved-sessions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'saved.json');
}

test('shared bookmarks serialize concurrent changes and survive server restart', async t => {
  const file = await setup(t);
  const revisions = [];
  const store = await new SavedSessions(file, snapshot => revisions.push(snapshot.revision)).load();
  await Promise.all([store.change('add', [entry('one')]), store.change('add', [entry('two')]), store.change('add', [entry('one', 'other-host')])]);
  await Promise.all([store.change('remove', [entry('one')]), store.change('metadata', [{ ...entry('two'), title: 'Renamed' }])]);
  assert.deepEqual(revisions, [1, 2, 3, 4, 5]);
  const reloaded = await new SavedSessions(file).load();
  assert.deepEqual(reloaded.snapshot(), store.snapshot());
  assert.deepEqual(store.snapshot().entries, [{ ...entry('two'), title: 'Renamed' }, entry('one', 'other-host')]);
});

test('migration merges without duplicates or reviving removals; explicit add can restore', async t => {
  const file = await setup(t);
  const store = await new SavedSessions(file).load();
  await store.change('import', [entry('one'), entry('one')]);
  await store.change('remove', [entry('one')]);
  await store.change('metadata', [{ ...entry('one'), title: 'Stale device' }]);
  const restarted = await new SavedSessions(file).load();
  await restarted.change('import', [entry('one'), entry('two')]);
  assert.deepEqual(restarted.snapshot().entries, [entry('two')]);
  await restarted.change('add', [entry('one')]);
  const revision = restarted.snapshot().revision;
  await restarted.change('import', [{ ...entry('one'), title: 'Old title' }]);
  assert.equal(restarted.snapshot().revision, revision);
  assert.equal(restarted.snapshot().entries[1].title, 'Session one');
});

test('failed writes and malformed input do not change or broadcast state; later writes work', async t => {
  const file = await setup(t);
  await mkdir(file);
  let broadcasts = 0;
  const store = new SavedSessions(file, () => broadcasts++);
  await assert.rejects(store.change('add', [entry('one')]));
  assert.equal(broadcasts, 0);
  assert.equal(store.snapshot().revision, 0);
  store.stateFile = `${file}/valid.json`;
  await assert.rejects(store.change('add', [{ id: 'bad' }]));
  await assert.rejects(store.change('invalid', []));
  await store.change('add', [entry('one')]);
  assert.equal(broadcasts, 1);
  assert.equal(JSON.parse(await readFile(store.stateFile, 'utf8')).entries.length, 1);
});

test('corrupt persisted data is rejected, not replaced with an empty list', async t => {
  const file = await setup(t);
  await writeFile(file, 'broken');
  await assert.rejects(new SavedSessions(file).load());
  assert.equal(await readFile(file, 'utf8'), 'broken');
});
