import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { FakeCodexAppServer } from './helpers/fake-app-server.mjs';
import { startPanel, stopPanel } from './helpers/panel-harness.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/codex-app-server-0.153.2.json', import.meta.url)));

for (const outcome of ['success', 'failure']) {
  test(`composer edits survive a slow image upload ${outcome}`, { timeout: 30000 }, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'panel-upload-drafts-'));
    const servers = fixture.hosts.map(host => new FakeCodexAppServer(fixture, host));
    let panel, browser, release;
    t.after(async () => {
      release?.();
      await browser?.close();
      await stopPanel(panel);
      await Promise.all(servers.map(server => server.close()));
      await rm(directory, { recursive: true, force: true });
    });
    await Promise.all(servers.map(server => server.listen()));
    panel = await startPanel({ fixture, fakeServers: servers, directory });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const host = fixture.hosts[1];
    await page.goto(`${panel.url}/?${new URLSearchParams({ host: host.id, workspace: host.defaultCwd, thread: host.thread.id })}`);
    await page.waitForFunction(() => !document.querySelector('#attachImage').disabled);
    await page.locator('#imageFiles').setInputFiles({
      name: 'draft.png', mimeType: 'image/png', buffer: Buffer.from(fixture.imagePrompt.url.split(',')[1], 'base64'),
    });
    await page.waitForFunction(() => document.querySelectorAll('.attachment').length === 1 && !document.querySelector('#send').disabled);
    let arrived;
    const uploading = new Promise(resolve => { arrived = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/uploads/*', async route => {
      if (route.request().method() !== 'PUT') return route.continue();
      arrived();
      await gate;
      if (outcome === 'failure') return route.fulfill({
        status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Fixture transfer failed' }),
      });
      await route.continue();
    });
    await page.locator('#prompt').fill('Caption already submitted');
    await page.locator('#send').click();
    await uploading;
    await page.locator('#prompt').fill('New draft typed while the upload is running');
    release();
    await page.waitForFunction(() => !document.querySelector('#send').disabled);
    assert.equal(await page.locator('#prompt').inputValue(), 'New draft typed while the upload is running');
    const sends = servers[1].requests.filter(request => ['turn/start', 'turn/steer'].includes(request.method));
    assert.equal(sends.length, outcome === 'success' ? 1 : 0);
    if (sends.length) assert.equal(sends[0].params.input[0].text, 'Caption already submitted');
    await page.reload();
    await page.waitForFunction(() => !document.querySelector('#renameThread').disabled && !document.querySelector('#send').disabled);
    assert.equal(await page.locator('#prompt').inputValue(), 'New draft typed while the upload is running');
  });
}
