import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { FakeCodexAppServer } from './helpers/fake-app-server.mjs';
import { startPanel, stopPanel } from './helpers/panel-harness.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/codex-app-server-0.153.2.json', import.meta.url)));

test('wake reconnect failures keep each tab selected and recover without losing drafts', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-wake-'));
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
  await context.addInitScript(() => {
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      constructor(...args) { super(...args); window.testPanelSocket = this; }
    };
  });
  const selections = [
    [fixture.hosts[0], fixture.hosts[0].thread],
    [fixture.hosts[0], fixture.hosts[0].otherWorkspaceThreads[0]],
    [fixture.hosts[1], fixture.hosts[1].thread],
  ];
  const pages = await Promise.all(selections.map(async ([host, thread], index) => {
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(`${panel.url}/?${new URLSearchParams({ host: host.id, workspace: '', thread: thread.id })}`);
    await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
    await page.locator('#prompt').fill(`Draft in tab ${index}`);
    return page;
  }));
  const urls = pages.map(page => page.url());
  const historyLengths = await Promise.all(pages.map(page => page.evaluate(() => history.length)));
  let failing = true;
  servers.forEach((server, index) => {
    const original = server.rpc.bind(server);
    server.rpc = (method, params) => {
      if (failing && method === (index ? 'thread/resume' : 'thread/list')) throw new Error('Fixture host still waking up');
      return original(method, params);
    };
  });
  await Promise.all(pages.map(page => page.evaluate(() => window.testPanelSocket.close())));
  await Promise.all(pages.map(page => page.locator('#notice').filter({ hasText: 'Fixture host still waking up' }).waitFor()));
  for (const [index, page] of pages.entries()) {
    assert.equal(page.url(), urls[index], 'a failed restore must not erase the tab URL');
    assert.equal(await page.locator('#prompt').inputValue(), `Draft in tab ${index}`);
    assert.equal(await page.locator('#send').isDisabled(), true, 'do not send into an unrestored session');
    assert.ok((await page.locator('#conversation').innerText()).includes(index === 2 ? 'Remote fixture answer'
      : index === 1 ? 'Other workspace fixture answer' : 'Newest fixture prompt'), 'cached conversation remains visible');
  }
  failing = false;
  // No fresh host/status notification: retry must recover the saved selection itself.
  await Promise.all(pages.map(page => page.waitForFunction(() => !document.querySelector('#renameThread').disabled)));
  for (const [index, page] of pages.entries()) {
    assert.equal(page.url(), urls[index]);
    assert.equal(await page.locator('#prompt').inputValue(), `Draft in tab ${index}`);
    assert.equal(await page.evaluate(() => history.length), historyLengths[index], 'recovery is not a new browser visit');
  }

  // A host can disappear from discovery while its SSH tunnel is reconnecting.
  const port = Number(new URL(panel.url).port);
  await stopPanel(panel);
  panel = await startPanel({ fixture: { ...fixture, hosts: [fixture.hosts[0]] }, fakeServers: [servers[0]], directory, port });
  const remote = pages[2];
  await remote.waitForFunction(() => document.querySelector('#hostStatus').textContent.includes('unavailable'));
  assert.equal(remote.url(), urls[2], 'missing remote must not fall back to another tab’s remembered host');
  assert.equal(await remote.locator('#prompt').inputValue(), 'Draft in tab 2');
  await remote.reload();
  await remote.waitForFunction(() => document.querySelector('#hostStatus').textContent.includes('unavailable'));
  assert.equal(remote.url(), urls[2]);
  assert.equal(await remote.locator('#prompt').inputValue(), 'Draft in tab 2');
  await stopPanel(panel);
  panel = await startPanel({ fixture, fakeServers: servers, directory, port });
  await remote.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  assert.equal(remote.url(), urls[2]);
  assert.equal(await remote.locator('#prompt').inputValue(), 'Draft in tab 2');
  // A queued retry must not undo a deliberate session switch.
  failing = true;
  await remote.evaluate(() => window.testPanelSocket.close());
  await remote.locator('#notice').filter({ hasText: 'Fixture host still waking up' }).waitFor();
  failing = false;
  await remote.locator('#hostSelect').selectOption(fixture.hosts[0].id);
  await remote.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  const switchedUrl = remote.url();
  const remoteResumes = servers[1].requests.filter(request => request.method === 'thread/resume').length;
  await remote.waitForTimeout(6000);
  assert.equal(remote.url(), switchedUrl);
  assert.equal(servers[1].requests.filter(request => request.method === 'thread/resume').length, remoteResumes);
  assert.equal(servers.some(server => server.requests.some(request => ['turn/start', 'turn/steer'].includes(request.method))), false);
});
