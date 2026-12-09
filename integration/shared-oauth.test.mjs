import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { chromium } from 'playwright';
import { FakeCodexAppServer } from './helpers/fake-app-server.mjs';
import { startPanel, stopPanel, unusedPort } from './helpers/panel-harness.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const caddyBinary = process.env.CODEX_PANEL_TEST_CADDY || 'caddy';
const version = spawnSync(caddyBinary, ['version'], { encoding: 'utf8' });
const modernCaddy = /^v?2\.(?:1[1-9]|[2-9]\d)\./.test(version.stdout || '');

async function connectSocket(url, cookie) {
  const socket = new WebSocket(url.replace(/^http/, 'ws') + '/ws', {
    origin: url, headers: cookie ? { Cookie: cookie } : {},
  });
  await once(socket, 'open');
  return socket;
}

async function deniedSocket(url) {
  const socket = new WebSocket(url.replace(/^http/, 'ws') + '/ws', { origin: url });
  return new Promise((resolve, reject) => {
    socket.once('open', () => { socket.terminate(); reject(new Error('Unauthenticated WebSocket accepted')); });
    socket.once('error', reject);
    socket.once('unexpected-response', (_, response) => {
      response.resume();
      socket.on('error', () => {});
      socket.terminate();
      resolve(response.statusCode);
    });
  });
}

test('shared Caddy auth protects a new origin while direct Panel stays usable', {
  timeout: 60000,
  skip: modernCaddy ? false : 'Set CODEX_PANEL_TEST_CADDY to Caddy >= 2.11 (tested with 2.11.7)',
}, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-shared-oauth-'));
  const fixture = JSON.parse(await readFile(path.join(root, 'integration/fixtures/codex-app-server-0.153.2.json'), 'utf8'));
  const fakeServers = fixture.hosts.map((host) => new FakeCodexAppServer(fixture, host));
  let panel, caddy, browser, directSocket;
  let forcedStatus = 0;
  const authChecks = [];
  const auth = createServer((request, response) => {
    const url = new URL(request.url, 'http://auth.invalid');
    if (url.pathname === '/oauth2/auth') {
      authChecks.push({ group: url.searchParams.get('allowed_groups'), method: request.method });
      const owner = request.headers.cookie?.includes('session=owner');
      const wrong = request.headers.cookie?.includes('session=other');
      const status = forcedStatus || (wrong ? 403 : owner && url.searchParams.get('allowed_groups') === '/panel-owner' ? 202 : 401);
      if (status === 202) response.setHeader('Set-Cookie', ['refreshed=one; Path=/; HttpOnly', 'refreshed_1=two; Path=/; HttpOnly']);
      response.writeHead(status);
      response.end();
    } else if (url.pathname === '/oauth2/sign_in') {
      const target = request.headers['x-auth-request-redirect'];
      response.setHeader('Content-Type', 'text/html');
      response.end(`<a href="/oauth2/start?rd=${encodeURIComponent(target)}">Test login</a>`);
    } else if (url.pathname === '/oauth2/start') {
      forcedStatus = 0;
      response.writeHead(302, { 'Set-Cookie': 'session=owner; Path=/; HttpOnly; SameSite=Lax', Location: url.searchParams.get('rd') });
      response.end();
    } else {
      response.writeHead(404); response.end();
    }
  });
  t.after(async () => {
    directSocket?.terminate();
    await browser?.close();
    if (caddy && caddy.exitCode == null) {
      const exit = once(caddy, 'exit');
      caddy.kill('SIGTERM');
      await exit;
    }
    auth.closeAllConnections();
    await new Promise((resolve) => auth.close(resolve));
    await stopPanel(panel);
    await Promise.all(fakeServers.map((server) => server.close()));
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all(fakeServers.map((server) => server.listen()));
  panel = await startPanel({ fixture, fakeServers, directory });
  directSocket = await connectSocket(panel.url);
  await new Promise((resolve) => auth.listen(0, '127.0.0.1', resolve));
  const port = await unusedPort();
  const gatewayUrl = `http://127.0.0.1:${port}`;
  const config = path.join(directory, 'Caddyfile');
  await writeFile(config, `{
    admin off
    auto_https off
  }
  import ${path.join(root, 'deploy/shared-oauth.caddy')}
  ${gatewayUrl} {
    bind 127.0.0.1
    import panel_shared_oauth ${panel.url} 127.0.0.1:${auth.address().port} %2Fpanel-owner 3s
  }
  `);
  caddy = spawn(caddyBinary, ['run', '--config', config, '--adapter', 'caddyfile'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XDG_CONFIG_HOME: path.join(directory, 'config'), XDG_DATA_HOME: path.join(directory, 'data') },
  });
  let output = '';
  caddy.stdout.on('data', (chunk) => { output += chunk; });
  caddy.stderr.on('data', (chunk) => { output += chunk; });
  for (let attempt = 0; ; attempt++) {
    try { await fetch(gatewayUrl); break; } catch {
      if (attempt > 60 || caddy.exitCode != null) throw new Error(`Caddy failed to start: ${output}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  for (const route of ['/api/health', '/api/manage', '/api/storage', '/api/images/missing', '/app.js']) {
    const response = await fetch(gatewayUrl + route, { redirect: 'manual' });
    assert.equal(response.status, 401, route);
    assert.equal(response.headers.get('location'), null, 'API/assets must not redirect to login');
    await response.arrayBuffer();
  }
  assert.equal(await deniedSocket(gatewayUrl), 401);
  const beforeWrite = fakeServers.flatMap((server) => server.requests).length;
  const blocked = await fetch(gatewayUrl + '/api/uploads?host=fixture-local&allowed_groups=everyone', {
    method: 'POST', body: JSON.stringify({ files: [{ size: 4, type: 'image/png' }] }),
    headers: { 'Content-Type': 'application/json', 'X-Auth-Request-User': 'owner' },
  });
  assert.equal(blocked.status, 401);
  assert.equal(fakeServers.flatMap((server) => server.requests).length, beforeWrite, 'Denied write never reaches the daemon');
  const wrong = await fetch(gatewayUrl + '/api/health', { headers: { Cookie: 'session=other' } });
  assert.equal(wrong.status, 403);
  const allowed = await fetch(gatewayUrl + '/api/health', { headers: { Cookie: 'session=owner' } });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.getSetCookie().length, 2, 'All refreshed cookies reach the browser');
  assert.equal((await allowed.json()).ok, true);
  assert.ok(authChecks.every((check) => check.group === '/panel-owner' && check.method === 'GET'));

  // Preserve external Host/Origin and the upload POST body through the auth check.
  const uploadResponse = await fetch(gatewayUrl + '/api/uploads?host=fixture-local', {
    method: 'POST', headers: { Cookie: 'session=owner', Origin: gatewayUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ size: 4, type: 'image/png' }] }),
  });
  assert.equal(uploadResponse.status, 200);
  const upload = await uploadResponse.json();
  assert.ok(upload.id);
  assert.equal((await fetch(`${gatewayUrl}/api/uploads/${upload.id}?host=fixture-local`, {
    method: 'DELETE', headers: { Cookie: 'session=owner', Origin: gatewayUrl },
  })).status, 200);

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const route = '/?host=fixture-local&workspace=%2Ffixture%2Fworkspace&thread=' + fixture.hosts[0].thread.id;
  await page.goto(gatewayUrl + route);
  await page.getByText('Test login', { exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#threadTitle')?.textContent === 'Fixture active session', null, { timeout: 8000 })
    .catch(async (error) => {
      throw new Error(`${error.message}\nURL: ${page.url()}\nBrowser errors: ${errors.join('; ')}\nPage: ${(await page.locator('body').innerText()).slice(0, 1500)}\nCaddy: ${output.slice(-4000)}`);
    });
  assert.equal(page.url(), gatewayUrl + route, 'Login preserves all deep-link parameters');
  const draft = 'Keep this draft across SSO expiry';
  await page.locator('#prompt').fill(draft);
  await page.locator('#imageFiles').setInputFiles({
    name: 'draft.png', mimeType: 'image/png',
    buffer: Buffer.from(fixture.hosts[0].newTurn.image.dataBase64, 'base64'),
  });
  await page.locator('#attachments img').waitFor({ state: 'attached' });
  await page.waitForFunction(() => !document.querySelector('#send').disabled
    && document.querySelector('#draftStatus')?.textContent === 'Draft saved in this browser');
  const sendsBefore = fakeServers.flatMap((server) => server.requests).filter((request) => request.method === 'turn/start' || request.method === 'turn/steer').length;
  forcedStatus = 401;
  await page.locator('#panelAccessNotice').waitFor();
  assert.match(await page.locator('#panelAccessNotice').textContent(), /Sign in again/);
  assert.equal(await page.locator('#panelAccessNotice a').getAttribute('href'), gatewayUrl + route);
  assert.equal(await page.locator('#prompt').inputValue(), draft);
  const box = await page.locator('#panelAccessNotice').boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390, 'Notice fits mobile viewport');
  await page.screenshot({ path: path.join(directory, 'login-expired.png') });
  assert.equal(directSocket.readyState, WebSocket.OPEN, 'Old direct connection is unaffected');
  assert.equal((await fetch(panel.url + '/api/health')).status, 200);
  await page.getByRole('link', { name: 'Sign in again', exact: true }).click();
  await page.getByText('Test login', { exact: true }).click();
  await page.waitForFunction((value) => document.querySelector('#prompt')?.value === value, draft);
  await page.locator('#attachments img').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#attachments img').getAttribute('alt'), 'draft.png');
  assert.equal(page.url(), gatewayUrl + route);
  assert.equal(await page.locator('#panelAccessNotice').count(), 0);
  assert.equal(fakeServers.flatMap((server) => server.requests).filter((request) => request.method === 'turn/start' || request.method === 'turn/steer').length, sendsBefore, 'Reauthentication never sends a prompt');

  // Even a misconfigured gateway redirect must not forward an API write to login.
  let followedLogin = false;
  await page.route('**/api/redirect-fixture', (route) => route.fulfill({ status: 307, headers: { Location: '/login-fixture' } }));
  await page.route('**/login-fixture', (route) => { followedLogin = true; return route.fulfill({ status: 200 }); });
  const redirectError = await page.evaluate(async () => {
    const { panelFetch } = await import('/ui-helpers.js');
    try { await panelFetch('/api/redirect-fixture', { method: 'POST', body: 'do not forward' }); }
    catch (error) { return error.code; }
  });
  assert.equal(redirectError, 'PANEL_ACCESS_REQUIRED');
  assert.equal(followedLogin, false);

  for (const route of ['/manage', '/tui']) {
    forcedStatus = 0;
    const view = await context.newPage();
    view.on('pageerror', (error) => errors.push(error.message));
    await view.goto(gatewayUrl + route);
    await view.waitForTimeout(300);
    forcedStatus = 403;
    await view.locator('#panelAccessNotice').waitFor();
    assert.match(await view.locator('#panelAccessNotice').textContent(), /cannot access/);
    await view.close();
  }
  forcedStatus = 503;
  assert.equal((await fetch(gatewayUrl + '/api/health', { headers: { Cookie: 'session=owner' } })).status, 503, 'Auth outage fails closed');
  assert.equal((await fetch(panel.url + '/api/health')).status, 200);
  assert.deepEqual(errors, []);
});
