import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { FakeCodexAppServer } from './helpers/fake-app-server.mjs';
import { startPanel, stopPanel } from './helpers/panel-harness.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/codex-app-server-0.153.2.json', import.meta.url)));

test('session menu: remote creation errors, late resume, duplicate create and explicit cd draft', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-session-settings-'));
  const servers = fixture.hosts.map(host => new FakeCodexAppServer(fixture, host));
  let panel, browser;
  t.after(async () => {
    await browser?.close(); await stopPanel(panel);
    await Promise.all(servers.map(server => server.close()));
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all(servers.map(server => server.listen()));
  const remote = servers[1], host = fixture.hosts[1];
  let heldResume, heldStart, holdStart = false, failStart = true;
  const handle = remote.handleMessage.bind(remote), rpc = remote.rpc.bind(remote);
  remote.handleMessage = (socket, data) => {
    const message = JSON.parse(String(data));
    if (message.method === 'thread/resume' && !heldResume) { heldResume = { socket, data }; return; }
    if (message.method === 'thread/start' && holdStart) { heldStart = { socket, data }; return; }
    handle(socket, data);
  };
  remote.rpc = (method, params) => {
    if (method === 'thread/start' && failStart) throw new Error('Starting directory does not exist');
    return rpc(method, params);
  };
  panel = await startPanel({ fixture, fakeServers: servers, directory });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const originalUrl = `${panel.url}/?${new URLSearchParams({ host: host.id, workspace: '', thread: host.thread.id })}`;
  await page.goto(originalUrl);
  await page.waitForFunction(() => document.querySelector('#sessionStatus').textContent.includes('Connecting'));
  await page.locator('#prompt').fill('Keep the original draft');
  await page.locator('#newThread').click();
  assert.equal(await page.locator('#sessionIdentity').isVisible(), false, 'a new session must not show the old session ID');
  await page.locator('#sessionPath').fill('/missing folder');
  await page.locator('#applySessionPath').click();
  await page.locator('#sessionDialogError').filter({ hasText: 'does not exist' }).waitFor();
  assert.equal(page.url(), originalUrl);
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep the original draft');
  assert.equal(await page.locator('#sessionPath').inputValue(), '/missing folder');
  failStart = false;
  holdStart = true;
  const cwd = '/remote/project with spaces';
  await page.locator('#sessionPath').fill(cwd);
  await page.locator('#applySessionPath').click();
  await page.waitForFunction(() => document.querySelector('#applySessionPath').disabled);
  await page.locator('#applySessionPath').evaluate(button => button.click());
  for (let i = 0; !heldStart && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(heldStart);
  handle(heldStart.socket, heldStart.data);
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled && !document.querySelector('#sessionDialog').open);
  assert.equal(await page.locator('#send').isDisabled(), false, 'old opening state must not disable the new session');
  assert.equal(new URL(page.url()).searchParams.get('workspace'), cwd);
  assert.match(await page.locator('#threadMeta').textContent(), /remote\/project with spaces/);
  assert.equal(await page.locator('#prompt').inputValue(), '');
  assert.equal(remote.requests.filter(r => r.method === 'thread/start').length, 2, 'one failed and one successful create only');
  assert.equal(servers[0].requests.some(r => r.method === 'thread/start'), false);
  assert.ok(heldResume);
  handle(heldResume.socket, heldResume.data);
  await page.waitForTimeout(150);
  assert.ok(new URL(page.url()).searchParams.get('thread').endsWith('9999'), 'late resume must not replace the new session');

  await page.locator('#prompt').fill('Unfinished new prompt');
  await page.locator('#sessionSettings').focus();
  await page.keyboard.press('Enter');
  const sessionId = new URL(page.url()).searchParams.get('thread');
  assert.equal(await page.locator('#sessionId').textContent(), sessionId);
  assert.equal(await page.locator('#sessionIdentity input, #sessionIdentity textarea, #sessionIdentity [contenteditable]').count(), 0);
  assert.equal(await page.locator('#sessionDialogHost').textContent(), host.label);
  await page.locator('#copySessionId').click();
  await page.locator('#sessionIdStatus').filter({ hasText: 'Session ID copied' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), sessionId);
  assert.equal(await page.locator('#prompt').inputValue(), 'Unfinished new prompt');
  assert.equal(await page.locator('#sessionPath').inputValue(), cwd);
  assert.equal(await page.locator('.chat-header #renameThread').count(), 0);
  await page.locator('#sessionPath').fill('~/wrong');
  await page.locator('#applySessionPath').click();
  await page.locator('#sessionDialogError').filter({ hasText: 'absolute path' }).waitFor();
  await page.locator('#sessionPath').fill('/remote/new "folder"');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: '/tmp/codex-panel-session-settings-mobile.png' });
  assert.equal(await page.locator('#sessionId').evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth), true, 'full ID fits on phone without scrolling');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator('#applySessionPath').click();
  const draft = await page.locator('#prompt').inputValue();
  assert.match(draft, /Try cd.*verify with pwd/);
  assert.ok(draft.includes(JSON.stringify('/remote/new "folder"')));
  assert.ok(draft.endsWith('\n\nUnfinished new prompt'));
  assert.ok((await page.locator('#threadMeta').textContent()).includes(cwd), 'do not claim the directory changed');
  assert.equal(servers.some(server => server.requests.some(r => ['turn/start', 'turn/steer'].includes(r.method))), false);
  await page.reload();
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  assert.equal(await page.locator('#prompt').inputValue(), draft);

  await page.locator('#sessionSettings').click();
  assert.equal(await page.locator('#sessionId').textContent(), sessionId);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Clipboard denied'); } } });
    document.execCommand = () => false;
  });
  await page.locator('#copySessionId').click();
  await page.locator('#sessionIdStatus').filter({ hasText: 'Could not copy' }).waitFor();
  assert.equal(await page.evaluate(() => window.getSelection().toString()), sessionId);
  await page.locator('#closeSessionDialog').click();

  // Empty path means the daemon default, not a stale filter or another host's path.
  const local = servers[0];
  await page.goto(`${panel.url}/?host=${fixture.hosts[0].id}&workspace=`);
  await page.waitForFunction(() => document.querySelector('#hostStatus').textContent.includes('connected'));
  await page.locator('#sessionSettings').click();
  assert.equal(await page.locator('#sessionActions').isVisible(), false);
  await page.locator('#sessionPath').fill('');
  await page.locator('#applySessionPath').click();
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  const defaultStart = local.requests.find(r => r.method === 'thread/start');
  assert.equal(Object.hasOwn(defaultStart.params, 'cwd'), false);
  assert.equal(new URL(page.url()).searchParams.get('workspace'), fixture.hosts[0].defaultCwd);

  // A late create response belongs to the host that received it, not the newly selected host.
  let localStart;
  const localHandle = local.handleMessage.bind(local);
  local.handleMessage = (socket, data) => {
    if (JSON.parse(String(data)).method === 'thread/start') { localStart = { socket, data }; return; }
    localHandle(socket, data);
  };
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('#newThread').click();
  await page.locator('#applySessionPath').click();
  await page.waitForFunction(() => document.querySelector('#applySessionPath').disabled);
  await page.locator('#closeSessionDialog').click();
  await page.locator('#hostSelect').selectOption(host.id);
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  const selectedUrl = page.url();
  assert.ok(localStart);
  localHandle(localStart.socket, localStart.data);
  await page.waitForTimeout(150);
  assert.equal(page.url(), selectedUrl);
  assert.deepEqual(errors, []);
});
