import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { FakeCodexAppServer } from './helpers/fake-app-server.mjs';
import { startPanel, stopPanel } from './helpers/panel-harness.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/codex-app-server-0.153.2.json', import.meta.url)));
const attention = JSON.parse(await readFile(new URL('./fixtures/attention-0.163.0.json', import.meta.url)));
assert.equal(attention.recordedAgainst.appServerVersion, '0.163.0');

test('sidebar activity and tab-local unread: background, scroll, reload, hosts and no history preloads', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-attention-'));
  const servers = fixture.hosts.map(host => new FakeCodexAppServer(fixture, host));
  let panel, browser;
  t.after(async () => {
    await browser?.close(); await stopPanel(panel);
    await Promise.all(servers.map(server => server.close()));
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all(servers.map(server => server.listen()));
  const server = servers[0], host = server.hostFixture;
  // Keep metadata and summary history consistent with emitted terminal events.
  server.currentThread = () => structuredClone(host.thread);
  const background = host.otherWorkspaceThreads[0];
  host.history.initialNewestFirst[0].items.push({ id: 'long-existing', type: 'agentMessage', text: 'Earlier history paragraph.\n\n'.repeat(90) });
  panel = await startPanel({ fixture, fakeServers: servers, directory });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage(), other = await context.newPage();
  const route = (target, threadId) => `${panel.url}/?${new URLSearchParams({ host: target.id, workspace: '', ...(threadId ? { thread: threadId } : {}) })}`;
  const row = (tab, id) => tab.locator(`.thread-row[href*="thread=${id}"]`);
  const errors = [];
  for (const tab of [page, other]) { tab.setDefaultTimeout(5000); tab.on('pageerror', error => errors.push(error.message)); }
  await page.clock.install();
  await page.goto(route(host, host.thread.id));
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  await row(page, host.thread.id).getByText('Working', { exact: true }).waitFor();
  const historyReads = () => server.requests.filter(request => ['thread/resume', 'thread/turns/list'].includes(request.method)).length;
  const initialReads = historyReads();
  host.thread.status = attention.waiting;
  await page.clock.fastForward(30000);
  await row(page, host.thread.id).getByText('Waiting', { exact: true }).waitFor();
  assert.equal(historyReads(), initialReads, 'periodic status refresh must not fetch session histories');
  await other.goto(route(host)); // This tab has not opened any thread.
  await row(other, host.thread.id).waitFor();
  server.broadcast('thread/status/changed', { threadId: background.id, status: attention.waiting });
  await row(page, background.id).getByText('Waiting', { exact: true }).waitFor();
  server.broadcast('turn/completed', { threadId: background.id, turn: { id: 'unfollowed', status: 'completed', items: [] } });
  await row(page, background.id).getByText('Waiting', { exact: true }).waitFor({ state: 'detached' });
  assert.equal(await row(page, background.id).locator('.thread-unread').count(), 0);
  assert.equal(server.requests.some(request => ['thread/resume', 'thread/turns/list'].includes(request.method) && request.params.threadId === background.id), false);

  await other.bringToFront();
  // Headless Chromium may keep all pages visible; simulate the Page Visibility
  // API transition as well, while retaining real browser focus/DOM/scroll.
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  const turn = { id: 'attention-finished', status: 'completed', items: [{ id: 'attention-reply', type: 'agentMessage', text: 'The watched work is done.' }] };
  host.thread.status = attention.idle;
  host.history.initialNewestFirst.forEach(entry => { entry.status = 'completed'; });
  host.history.initialNewestFirst.unshift(turn);
  server.broadcast('item/completed', { threadId: host.thread.id, turnId: turn.id, item: turn.items[0] });
  server.broadcast('turn/completed', { threadId: host.thread.id, turn });
  await row(page, host.thread.id).getByText('Done', { exact: true }).waitFor();
  assert.equal(await row(other, host.thread.id).locator('.thread-unread').count(), 0, 'unopened sessions do not become unread');
  await other.goto(route(host, host.thread.id));
  await other.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  assert.equal(await row(page, host.thread.id).locator('.thread-unread').count(), 1, 'reading elsewhere must not clear this tab');

  // Reload on a different host preserves attention without reading the old one.
  await page.goto(route(servers[1].hostFixture));
  await row(page, servers[1].hostFixture.thread.id).waitFor();
  await page.reload();
  await row(page, servers[1].hostFixture.thread.id).waitFor();
  await page.goto(route(host));
  await row(page, host.thread.id).getByText('Done', { exact: true }).waitFor();
  await page.bringToFront();
  await row(page, host.thread.id).click();
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  await row(page, host.thread.id).locator('.thread-unread').waitFor({ state: 'detached' });

  await page.locator('#conversation').evaluate(element => { element.scrollTop = 0; });
  const second = { id: 'scrolled-reply', type: 'agentMessage', text: 'New reply while reading older history.' };
  server.broadcast('item/completed', { threadId: host.thread.id, turnId: turn.id, item: second });
  await row(page, host.thread.id).getByText('New reply', { exact: true }).waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.locator('#conversation').evaluate(element => { element.scrollTop = element.scrollHeight; });
  await row(page, host.thread.id).locator('.thread-unread').waitFor({ state: 'detached' });
  server.broadcast('thread/status/changed', { threadId: host.thread.id, status: attention.idle });
  assert.equal(await row(page, host.thread.id).locator('.thread-unread').count(), 0, 'idle is not a completion event');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#openSidebar').click();
  server.broadcast('thread/status/changed', { threadId: host.thread.id, status: attention.working });
  server.broadcast('thread/status/changed', { threadId: background.id, status: attention.waiting });
  server.broadcast('item/completed', { threadId: host.thread.id, turnId: turn.id, item: { ...second, id: 'mobile-reply' } });
  await row(page, host.thread.id).getByText('Working', { exact: true }).waitFor();
  await row(page, host.thread.id).locator('.thread-unread').waitFor();
  await row(page, background.id).getByText('Waiting', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: '/tmp/codex-panel-session-indicators-mobile.png', animations: 'disabled' });
  await page.locator('#closeSidebar').click();
  await row(page, host.thread.id).locator('.thread-unread').waitFor({ state: 'detached' });
  server.dropConnections();
  await row(page, host.thread.id).getByText('Unknown', { exact: true }).waitFor({ state: 'attached' });
  assert.equal(await row(page, host.thread.id).locator('.thread-unread').count(), 0, 'disconnect is not done');
  assert.deepEqual(errors, []);
});
