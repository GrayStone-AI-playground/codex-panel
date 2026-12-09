import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { FakeCodexAppServer } from './helpers/fake-app-server.mjs';
import { startPanel, stopPanel } from './helpers/panel-harness.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/codex-app-server-0.153.2.json', import.meta.url)));

test('browser history restores sessions, hosts, workspaces and drafts without refresh entries', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-navigation-'));
  const servers = fixture.hosts.map(host => new FakeCodexAppServer(fixture, host));
  let panel, browser;
  t.after(async () => {
    await browser?.close(); await stopPanel(panel);
    await Promise.all(servers.map(server => server.close()));
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all(servers.map(server => server.listen()));
  panel = await startPanel({ fixture, fakeServers: servers, directory });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const local = servers[0].hostFixture, remote = servers[1].hostFixture;
  local.history.initialNewestFirst[0].items.push({ id: 'scroll-history', type: 'agentMessage', text: 'Earlier paragraph.\n\n'.repeat(100) });
  const other = local.otherWorkspaceThreads[0];
  const row = id => page.locator(`.thread-row[href*="thread=${id}"]`);
  const route = () => Object.fromEntries(new URL(page.url()).searchParams);
  const ready = async (host, thread, workspace = '') => {
    await page.waitForFunction(({ hostId, threadId, workspace }) => {
      const params = new URLSearchParams(location.search);
      return params.get('host') === hostId && params.get('thread') === threadId
        && params.get('workspace') === workspace && !document.querySelector('#renameThread').disabled
        && document.querySelector('.thread-row.selected')?.href.includes(`thread=${threadId}`);
    }, { hostId: host.id, threadId: thread.id, workspace });
    await page.locator('#conversation').getByText(thread.id === other.id ? 'Other workspace fixture answer'
      : thread.id === remote.thread.id ? 'Remote fixture answer' : 'Newest fixture prompt', { exact: true }).waitFor();
  };
  const length = () => page.evaluate(() => history.length);
  await page.goto(`${panel.url}/?${new URLSearchParams({ host: local.id, workspace: '', thread: local.thread.id })}`);
  await ready(local, local.thread);
  const initialLength = await length();
  await page.locator('#prompt').fill('Local session draft');
  await page.locator('#conversation').evaluate(element => { element.scrollTop = 150; });
  await page.waitForFunction(() => Math.abs(document.querySelector('#conversation').scrollTop - 150) < 2);
  await row(other.id).click();
  await ready(local, other);
  await page.locator('#prompt').fill('Other session draft');
  assert.equal(await length(), initialLength + 1);
  await row(other.id).click();
  await ready(local, other);
  assert.equal(await length(), initialLength + 1, 'reopening the current session is not a new visit');
  await page.goBack();
  await ready(local, local.thread);
  assert.equal(await page.locator('#prompt').inputValue(), 'Local session draft');
  await page.waitForFunction(() => Math.abs(document.querySelector('#conversation').scrollTop - 150) < 2);
  await page.goForward();
  await ready(local, other);
  assert.equal(await page.locator('#prompt').inputValue(), 'Other session draft');

  await page.locator('#hostSelect').selectOption(remote.id);
  await ready(remote, remote.thread, remote.defaultCwd);
  const remoteRoute = route();
  await page.locator('#prompt').fill('Remote draft');
  assert.equal(await length(), initialLength + 2, 'host selection adds one entry including its restored session');
  await page.goBack();
  await ready(local, other);
  await page.locator('#refreshThreads').click();
  await page.reload();
  await ready(local, other);
  assert.equal(await length(), initialLength + 2);
  await page.goForward();
  await ready(remote, remote.thread, remote.defaultCwd);
  assert.deepEqual(route(), remoteRoute, 'reload and list refresh preserve the Forward branch');
  assert.equal(await page.locator('#prompt').inputValue(), 'Remote draft');
  const resumes = () => servers[1].requests.filter(request => request.method === 'thread/resume').length;
  const beforeReconnect = resumes();
  servers[1].dropConnections();
  for (let attempt = 0; resumes() === beforeReconnect && attempt < 1000; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(resumes() > beforeReconnect);
  await ready(remote, remote.thread, remote.defaultCwd);
  assert.equal(await length(), initialLength + 2, 'daemon reconnect does not add a visit');

  await page.goBack();
  await ready(local, other);
  const workspace = page.locator('#workspaceInput');
  await workspace.fill(local.defaultCwd);
  await workspace.press('Enter');
  await page.waitForFunction(cwd => new URLSearchParams(location.search).get('workspace') === cwd, local.defaultCwd);
  await row(local.thread.id).click();
  await ready(local, local.thread, local.defaultCwd);
  await page.locator('#allWorkspaces').click();
  await ready(local, local.thread);
  await page.goBack();
  await ready(local, local.thread, local.defaultCwd);
  await page.goForward();
  await ready(local, local.thread);

  // An old host load must not overwrite a newer Back/Forward destination.
  servers[0].holdNextThreadList();
  await page.goBack();
  for (let attempt = 0; !servers[0].pendingThreadList && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(servers[0].pendingThreadList);
  await page.goForward();
  servers[0].releaseThreadList();
  await ready(local, local.thread);
  assert.equal(route().workspace, '');

  // Back during a send waits for acknowledgement and never sends to the destination session.
  await row(other.id).click();
  await ready(local, other);
  await row(local.thread.id).click();
  await ready(local, local.thread);
  await page.locator('#prompt').fill(local.liveTurn.steer.text);
  await page.locator('#send').click();
  for (let attempt = 0; !servers[0].pendingTurnSteer && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(servers[0].pendingTurnSteer);
  await page.goBack();
  assert.equal(route().thread, other.id);
  servers[0].acceptTurnSteer();
  await ready(local, other);
  assert.equal(await page.locator('#prompt').inputValue(), 'Other session draft');
  const steers = servers[0].requests.filter(request => request.method === 'turn/steer');
  assert.equal(steers.length, 1);
  assert.equal(steers[0].params.threadId, local.thread.id);

  await page.goForward();
  await ready(local, local.thread);
  const beforeNew = await length();
  await page.locator('#newThread').click();
  await page.locator('#applySessionPath').click();
  await page.waitForFunction(() => new URLSearchParams(location.search).get('thread')?.endsWith('9999') && !document.querySelector('#renameThread').disabled);
  assert.equal(await length(), beforeNew + 1);
  await page.goBack();
  await ready(local, local.thread);
  await page.locator('#manageLink').click();
  await page.waitForURL('**/manage');
  await page.goBack();
  await ready(local, local.thread);
  assert.deepEqual(errors, []);
});
