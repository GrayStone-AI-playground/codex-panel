import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { FakeCodexAppServer } from './helpers/fake-app-server.mjs';
import { startPanel, stopPanel } from './helpers/panel-harness.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/codex-app-server-0.153.2.json', import.meta.url)));
async function toggleBookmark(page) {
  await page.locator('#sessionSettings').click();
  await page.locator('#bookmarkThread').click();
  await page.waitForFunction(() => !document.querySelector('#bookmarkThread').disabled);
  await page.locator('#closeSessionDialog').click();
}

test('session title menu saves bookmarks while lists keep native links and no action buttons', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-saved-'));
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
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const local = servers[0].hostFixture, remote = servers[1].hostFixture;
  const row = (tab, id) => tab.locator(`#threadList .thread-row[href*="thread=${id}"]`);
  const saved = (tab, id) => tab.locator(`#savedSessionList a[href*="thread=${id}"]`);
  await page.addInitScript(() => {
    window.contextMenus = [];
    document.addEventListener('contextmenu', event => window.contextMenus.push({
      cancelled: event.defaultPrevented, href: event.target.closest('a')?.href,
    }));
  });
  await page.goto(`${panel.url}/?${new URLSearchParams({ host: local.id, workspace: local.defaultCwd, thread: local.thread.id })}`);
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  assert.equal(await page.locator('#savedSessions').evaluate(el => el.open), false);
  const beforeMenu = page.url();
  await row(page, local.thread.id).click({ button: 'right' });
  assert.deepEqual(await page.evaluate(() => window.contextMenus.map(event => event.cancelled)), [false]);
  assert.equal(page.url(), beforeMenu);
  assert.equal(await page.locator('#savedSessionCount').textContent(), '0');
  await page.keyboard.press('Escape');
  await row(page, local.thread.id).focus();
  await page.keyboard.press('Shift+F10');
  assert.deepEqual(await page.evaluate(() => window.contextMenus.map(event => event.cancelled)), [false, false]);
  await page.keyboard.press('Escape');
  const [newTab] = await Promise.all([
    context.waitForEvent('page'), row(page, local.thread.id).click({ modifiers: ['Control'] }),
  ]);
  await newTab.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  assert.equal(new URL(newTab.url()).searchParams.get('thread'), local.thread.id);
  assert.equal(page.url(), beforeMenu);
  await newTab.close();
  const historyReads = () => servers.reduce((sum, server) => sum + server.requests.filter(r => ['thread/resume', 'thread/turns/list'].includes(r.method)).length, 0);
  const initialReads = historyReads();
  assert.equal(await page.locator('#threadList button, #savedSessionList button').count(), 0);
  await page.locator('#prompt').fill('Keep my draft while saving');
  await page.locator('#sessionSettings').click();
  await page.locator('#bookmarkThread').click();
  await page.waitForFunction(() => document.querySelector('#savedSessionCount').textContent === '1');
  assert.equal(await page.locator('#bookmarkThread').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#bookmarkThread').textContent(), 'Remove from saved sessions');
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep my draft while saving');
  await page.screenshot({ path: '/tmp/codex-panel-bookmark-menu-desktop.png' });
  await page.locator('#closeSessionDialog').click();
  assert.equal(await page.locator('#bookmarkThread').isVisible(), false, 'bookmark action stays inside the title menu');
  assert.equal(page.url(), beforeMenu, 'bookmark action must not navigate');
  assert.equal(historyReads(), initialReads, 'bookmark action must not load history');
  assert.equal(await page.locator('#savedSessionCount').textContent(), '1');
  assert.equal(await row(page, local.thread.id).count(), 1, 'saving leaves the normal listing intact');
  await page.locator('#savedSessions summary').click();
  await saved(page, local.thread.id).waitFor();
  const otherTab = await context.newPage();
  await otherTab.goto(page.url());
  await otherTab.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  await otherTab.locator('#savedSessions summary').click();
  await saved(otherTab, local.thread.id).waitFor();
  await page.bringToFront();
  const beforeFilters = historyReads();
  await page.locator('#workspaceInput').fill('/no-matching-workspace');
  await page.locator('#workspaceInput').press('Enter');
  await page.locator('#threadSearch').fill('no-matching-session');
  await saved(page, local.thread.id).waitFor();
  assert.equal(await page.locator('#threadList .thread-row').count(), 0);
  assert.equal(historyReads(), beforeFilters, 'saved list adds no history subscriptions or loads');
  await page.locator('#clearThreadSearch').click();
  assert.equal(await page.locator('#threadSearch').inputValue(), '');
  assert.equal(await page.locator('#threadSearch').evaluate(el => document.activeElement === el), true);
  assert.equal(await page.locator('#clearThreadSearch').isVisible(), false);
  await page.locator('#hostSelect').selectOption(remote.id);
  await row(page, remote.thread.id).waitFor();
  await saved(page, local.thread.id).waitFor();
  await toggleBookmark(page);
  await otherTab.waitForFunction(() => document.querySelector('#savedSessionCount').textContent === '2');
  await saved(page, local.thread.id).click();
  await page.waitForFunction(id => new URLSearchParams(location.search).get('thread') === id && !document.querySelector('#renameThread').disabled, local.thread.id);
  await page.goBack();
  await page.waitForFunction(id => new URLSearchParams(location.search).get('thread') === id && !document.querySelector('#renameThread').disabled, remote.thread.id);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#savedSessionCount').textContent === '2');
  assert.equal(await page.locator('#savedSessions').evaluate(el => el.open), false, 'folded again after reload');
  await page.locator('#savedSessions summary').click();
  // Metadata changes update saved titles without changing stored identity.
  servers[1].hostFixture.thread.name = 'Renamed saved session';
  servers[1].broadcast('thread/name/updated', { threadId: remote.thread.id, threadName: 'Renamed saved session' });
  await saved(page, remote.thread.id).getByText('Renamed saved session', { exact: true }).waitFor();
  await page.screenshot({ path: '/tmp/codex-panel-saved-desktop.png' });
  await saved(page, local.thread.id).click({ button: 'right' });
  assert.equal(await page.evaluate(() => window.contextMenus.at(-1).cancelled), false);
  await page.keyboard.press('Escape');
  await saved(page, local.thread.id).click();
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  await page.locator('#sessionSettings').focus();
  await page.keyboard.press('Enter');
  await page.locator('#bookmarkThread').focus();
  await page.keyboard.press('Space');
  await otherTab.waitForFunction(() => document.querySelector('#savedSessionCount').textContent === '1');
  await saved(page, local.thread.id).waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement === document.querySelector('#bookmarkThread'));
  assert.equal(await page.locator('#bookmarkThread').textContent(), 'Save session');
  await page.locator('#closeSessionDialog').click();
  await page.locator('#newThread').click();
  assert.equal(await page.locator('#bookmarkThread').isVisible(), false, 'new sessions have no bookmark until created');
  await page.locator('#closeSessionDialog').click();
  assert.ok(initialReads >= 2);

  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const phone = await mobile.newPage();
  phone.setDefaultTimeout(5000);
  phone.on('pageerror', error => errors.push(error.message));
  await phone.goto(`${panel.url}/?${new URLSearchParams({ host: local.id, workspace: local.defaultCwd, thread: local.thread.id })}`);
  await phone.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  await phone.locator('#openSidebar').tap();
  assert.equal(await phone.locator('#threadList button, #savedSessionList button').count(), 0);
  assert.equal(await row(phone, local.thread.id).evaluate(el => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))), true);
  assert.notEqual(await row(phone, local.thread.id).evaluate(el => getComputedStyle(el).getPropertyValue('-webkit-touch-callout')), 'none');
  const beforeTap = phone.url();
  await phone.locator('#closeSidebar').tap();
  await phone.locator('#sessionSettings').tap();
  const phoneButton = phone.locator('#bookmarkThread');
  const box = await phoneButton.boundingBox();
  assert.ok(box.width >= 44 && box.height >= 44, 'menu action has a full touch target');
  await phoneButton.tap();
  await phone.waitForFunction(() => !document.querySelector('#bookmarkThread').disabled);
  await phone.screenshot({ path: '/tmp/codex-panel-bookmark-menu-mobile.png' });
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await phone.locator('#closeSessionDialog').tap();
  assert.equal(phone.url(), beforeTap, 'bookmark tap must not open the session');
  await phone.locator('#openSidebar').tap();
  await phone.locator('#savedSessions summary').tap();
  await saved(phone, local.thread.id).waitFor();
  await phone.screenshot({ path: '/tmp/codex-panel-saved-mobile.png' });
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.ok((await phone.locator('#threadList').boundingBox()).height > 100, 'normal list retains phone space');
  await phone.locator('#closeSidebar').tap();
  await phone.locator('#sessionSettings').tap();
  await phoneButton.tap();
  await phone.waitForFunction(() => document.querySelector('#savedSessionCount').textContent === '1');
  await phone.locator('#closeSessionDialog').tap();
  await page.waitForFunction(() => document.querySelector('#savedSessionCount').textContent === '1');
  assert.equal(await row(phone, local.thread.id).count(), 1);
  assert.deepEqual(errors, []);
});

test('independent devices migrate, sync removals and reconnect after Panel restart', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-shared-saved-'));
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
  const entry = host => ({ hostId: host.id, id: host.thread.id, title: host.thread.name, cwd: host.defaultCwd });
  const local = entry(fixture.hosts[0]), remote = entry(fixture.hosts[1]);
  const legacyKey = 'codex-panel-saved-sessions:v1';
  const devices = await Promise.all([browser.newContext(), browser.newContext()]);
  const pages = await Promise.all(devices.map(context => context.newPage()));
  for (const [index, page] of pages.entries()) {
    page.setDefaultTimeout(10000);
    await page.addInitScript(({ key, entries }) => {
      if (!localStorage.getItem('test-migration-seeded')) {
        localStorage.setItem(key, JSON.stringify(entries));
        localStorage.setItem('test-migration-seeded', 'yes');
      }
    }, { key: legacyKey, entries: index ? [local, remote] : [local] });
    await page.goto(`${panel.url}/?host=fixture-local&workspace=`);
    await page.waitForFunction(key => !localStorage.getItem(key), legacyKey);
  }
  for (const page of pages) await page.waitForFunction(() => document.querySelector('#savedSessionCount').textContent === '2');
  const [desktop, phone] = pages;
  await desktop.locator('#savedSessions summary').click();
  await desktop.locator(`#savedSessionList a[href*="thread=${local.id}"]`).click();
  await desktop.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  await toggleBookmark(desktop);
  await phone.waitForFunction(() => document.querySelector('#savedSessionCount').textContent === '1');
  // An offline device with a legacy copy must not resurrect the removed bookmark.
  await phone.evaluate(({ key, entry }) => localStorage.setItem(key, JSON.stringify([entry])), { key: legacyKey, entry: local });
  await phone.reload();
  await phone.waitForFunction(key => !localStorage.getItem(key), legacyKey);
  assert.equal(await phone.locator('#savedSessionCount').textContent(), '1');
  const port = Number(new URL(panel.url).port);
  await stopPanel(panel);
  panel = await startPanel({ fixture, fakeServers: servers, directory, port });
  // A completely fresh profile reads persisted server state, not browser storage.
  const fresh = await (await browser.newContext()).newPage();
  await fresh.goto(`${panel.url}/?host=fixture-local&workspace=`);
  await fresh.waitForFunction(() => document.querySelector('#savedSessionCount').textContent === '1');
  await phone.waitForFunction(() => document.querySelector('#hostDot').dataset.state === 'online');
  await phone.locator('#savedSessions summary').click();
  const remoteLink = phone.locator(`#savedSessionList a[href*="thread=${remote.id}"]`);
  await remoteLink.click();
  await phone.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  await toggleBookmark(phone);
  for (const page of [desktop, phone, fresh]) await page.waitForFunction(() => document.querySelector('#savedSessionCount').textContent === '0');
  assert.equal(servers.some(server => server.requests.some(request => request.method === 'panel/savedSessions')), false, 'bookmarks never reach a Codex daemon');
});
