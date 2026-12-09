import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { FakeCodexAppServer } from './helpers/fake-app-server.mjs';
import { startPanel, stopPanel } from './helpers/panel-harness.mjs';
import { UPLOAD_NOTE } from '../lib/uploads.mjs';

const appRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixtureDirectory = path.join(appRoot, 'integration', 'fixtures');
const fixtureSchemaVersion = 1;

async function loadFixtures() {
  const names = (await readdir(fixtureDirectory))
    .filter((name) => /^codex-app-server-.+\.json$/.test(name))
    .sort();
  assert.ok(names.length > 0, 'At least one versioned App Server fixture is required');
  return Promise.all(names.map(async (name) => {
    const fixture = JSON.parse(await readFile(path.join(fixtureDirectory, name), 'utf8'));
    validateFixture(name, fixture);
    return { name, fixture };
  }));
}

function validateFixture(name, fixture) {
  assert.equal(fixture.fixtureSchemaVersion, fixtureSchemaVersion, `${name} fixture schema`);
  const versions = fixture.recordedAgainst || {};
  for (const field of ['codexCliVersion', 'appServerVersion', 'protocolVersion', 'createdAt']) {
    assert.equal(typeof versions[field], 'string', `${name} must mark ${field}`);
    assert.ok(versions[field], `${name} must not have an empty ${field}`);
  }
  assert.match(versions.codexCliVersion, /^\d+\.\d+\.\d+(?:[-+].+)?$/);
  assert.match(versions.appServerVersion, /^\d+\.\d+\.\d+(?:[-+].+)?$/);
  assert.equal(name, `codex-app-server-${versions.appServerVersion}.json`);
  assert.match(fixture.source || '', /synthetic|recorded/i, `${name} must say where its data came from`);
  assert.ok(Array.isArray(fixture.hosts) && fixture.hosts.length >= 2, `${name} must exercise host switching`);
  assert.ok(fixture.hosts[0].otherWorkspaceThreads?.length, `${name} must exercise workspace filtering`);
  assert.ok(fixture.hosts[0].liveTurn?.steer?.text, `${name} must include versioned steer input`);
  assert.ok(fixture.hosts[0].newTurn?.text, `${name} must include versioned composer input`);
  assert.ok(fixture.hosts[0].newTurn?.image?.dataBase64, `${name} must include versioned image data`);
  assert.match(fixture.imageDisplay.appServerVersion, /^\d+\.\d+\.\d+$/);
  assert.match(fixture.archiveVerification.appServerVersion, /^\d+\.\d+\.\d+$/);
  assert.match(fixture.linkNavigation.appServerVersion, /^\d+\.\d+\.\d+$/);
  assert.equal(fixture.steerTimeline.appServerVersion, versions.appServerVersion);
}

async function waitForText(page, selector, expected) {
  await page.waitForFunction(({ selector: target, expected: text }) => (
    document.querySelector(target)?.textContent?.includes(text)
  ), { selector, expected });
}

async function userMessages(page) {
  return page.locator('.item-userMessage .item-text').evaluateAll((nodes) => (
    nodes.map((node) => node.textContent.trim())
  ));
}

function routeValues(page) {
  const url = new URL(page.url());
  return {
    host: url.searchParams.get('host'),
    workspace: url.searchParams.get('workspace'),
    thread: url.searchParams.get('thread'),
  };
}

async function waitFor(check, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

async function waitForItemLabel(page, text, label) {
  await page.waitForFunction(({ text: itemText, label: expectedLabel }) => {
    const item = [...document.querySelectorAll('.item-userMessage')]
      .find((candidate) => candidate.textContent.includes(itemText));
    return item?.querySelector('.item-label')?.textContent === expectedLabel;
  }, { text, label });
}

async function placeCommandInViewport(page) {
  return page.evaluate(() => {
    const conversation = document.querySelector('#conversation');
    const command = document.querySelector('.item-commandExecution');
    conversation.scrollTop = Math.max(0, command.offsetTop - conversation.offsetTop - 80);
    return {
      scrollTop: conversation.scrollTop,
      commandTop: command.getBoundingClientRect().top,
    };
  });
}

async function commandViewportPosition(page) {
  return page.evaluate(() => {
    const conversation = document.querySelector('#conversation');
    const command = document.querySelector('.item-commandExecution');
    return {
      scrollTop: conversation.scrollTop,
      commandTop: command.getBoundingClientRect().top,
    };
  });
}

for (const { name, fixture } of await loadFixtures()) {
  test(`setup guide includes managed daemon and tunnel with ${name}`, { timeout: 30000 }, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'codex-panel-guide-'));
    const fakeServers = fixture.hosts.map((host) => new FakeCodexAppServer(fixture, host));
    let panel;
    let browser;
    t.after(async () => {
      await browser?.close();
      await stopPanel(panel);
      await Promise.all(fakeServers.map((server) => server.close()));
      await rm(directory, { recursive: true, force: true });
    });
    await Promise.all(fakeServers.map((server) => server.listen()));
    panel = await startPanel({ fixture, fakeServers, directory });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${panel.url}/manage`);
    await waitForText(page, '#daemonUnitText', 'WorkingDirectory=');
    await waitForText(page, '#panelDisk', 'available');
    await waitForText(page, '#uploadStorage', 'uploads 0.0 GB / 5.0 GB');
    assert.match(await page.locator('#uploadStorage').textContent(), /protected/);
    const daemon = await page.locator('#daemonUnitText').textContent();
    assert.match(daemon, /^Type=forking$/m);
    assert.match(daemon, /^WorkingDirectory=%h$/m);
    assert.match(daemon, /^ExecStart=%h\/\.local\/bin\/codex app-server daemon start$/m);
    assert.match(daemon, /^ExecStartPre=%h\/\.local\/bin\/codex app-server daemon stop$/m);
    assert.match(daemon, /^ExecStop=%h\/\.local\/bin\/codex app-server daemon stop$/m);
    assert.match(daemon, /^Restart=always$/m);
    assert.equal(await page.locator('[data-copy="daemonUnitText"]').count(), 1);

    await page.locator('#panelAddress').fill('panel-test.example');
    await waitForText(page, '#unitText', 'panel-test.example');
    const tunnel = await page.locator('#unitText').textContent();
    assert.match(tunnel, /^After=network-online.target codex-managed-app-server.service$/m);
    assert.match(tunnel, /^Wants=network-online.target codex-managed-app-server.service$/m);
    assert.match(tunnel, /%l\.sock:%h\/\.codex\/app-server-control\/app-server-control\.sock/);
    assert.doesNotMatch(tunnel, /ExecStartPre|daemon start/);
    assert.equal(await page.locator('#daemonUnitText').textContent(), daemon);
    const enable = await page.locator('#enableCommand').textContent();
    assert.match(enable, /enable --now codex-managed-app-server.service/);
    assert.match(enable, /enable codex-panel-tunnel.service/);
    assert.match(enable, /restart codex-panel-tunnel.service/);
    assert.match(await page.locator('.setup').textContent(), /loginctl enable-linger/);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
  });

  const version = fixture.recordedAgainst.appServerVersion;
  test(`real browser flow with Codex App Server ${version} fixture`, { timeout: 45000 }, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), `codex-panel-${version}-`));
    const fakeServers = fixture.hosts.map((host) => new FakeCodexAppServer(fixture, host));
    let panel;
    let browser;
    t.after(async () => {
      await browser?.close();
      await stopPanel(panel);
      await Promise.all(fakeServers.map((server) => server.close()));
      await rm(directory, { recursive: true, force: true });
    });

    await Promise.all(fakeServers.map((server) => server.listen()));
    panel = await startPanel({ fixture, fakeServers, directory });
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      throw new Error(`${error.message}\nInstall the test browser with: npx playwright install chromium`);
    }
    const context = await browser.newContext({ viewport: { width: 1280, height: 650 } });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.goto(panel.url);
    await waitForText(page, '#threadTitle', 'Fixture active session');
    await page.locator('#sessionSettings').click();
    assert.equal(await page.getByRole('button', { name: 'Archive Fixture active session', exact: true }).isDisabled(), true);
    await page.locator('#closeSessionDialog').click();
    assert.equal(await page.locator('#threadList .thread-restore').count(), 0, 'Restore controls belong only to archived sessions');
    await waitForText(page, '#sessionStatus', 'Working');
    await page.waitForFunction(() => new URLSearchParams(location.search).has('thread'));
    assert.deepEqual(routeValues(page), {
      host: 'fixture-local',
      workspace: '/fixture/workspace',
      thread: fixture.hosts[0].thread.id,
    });
    assert.match(await page.title(), /Fixture active session — fixture-local — Codex Panel/);
    const prompt = page.locator('#prompt');
    const compactHeight = (await prompt.boundingBox()).height;
    await prompt.fill(Array.from({ length: 30 }, (_, i) => `Draft line ${i}`).join('\n'));
    const expandedHeight = (await prompt.boundingBox()).height;
    assert.ok(expandedHeight > compactHeight, 'composer grows with a long draft');
    assert.ok(expandedHeight <= page.viewportSize().height * 0.3 + 1, 'composer leaves room for the conversation');
    assert.ok(await prompt.evaluate((element) => element.scrollHeight > element.clientHeight), 'long drafts scroll inside the input');
    await prompt.fill('');
    assert.equal((await prompt.boundingBox()).height, compactHeight);
    await prompt.pressSequentially('Keep native undo');
    await prompt.press('Control+z');
    assert.notEqual(await prompt.inputValue(), 'Keep native undo');
    await prompt.press('Control+y');
    assert.equal(await prompt.inputValue(), 'Keep native undo');
    await prompt.fill('');
    assert.deepEqual(await userMessages(page), [
      'Old cached prompt that must disappear',
      'Newest fixture prompt',
    ]);
    assert.equal(await page.locator('.thread-row').count(), 1);
    assert.equal((await page.locator('.thread-row-title').textContent()).trim(), 'Fixture active session');
    assert.equal(await page.getByText('Fixture other workspace session', { exact: true }).count(), 0);

    await page.locator('#workspaceInput').fill('/fixture/other-workspace');
    await page.locator('#workspaceInput').press('Enter');
    await waitForText(page, '#workspaceStatus', '1 session in this workspace');
    await waitForText(page, '#threadList', 'Fixture other workspace session');
    assert.equal(await page.locator('.thread-row').count(), 1);
    assert.equal(await page.locator('#threadList').getByText('Fixture active session', { exact: true }).count(), 0);
    const otherThreadLink = page.locator('.thread-row');
    assert.equal(await otherThreadLink.evaluate((element) => element.tagName), 'A');
    const otherThreadHref = await otherThreadLink.getAttribute('href');
    const otherThreadUrl = new URL(otherThreadHref, panel.url);
    assert.equal(otherThreadUrl.searchParams.get('host'), 'fixture-local');
    assert.equal(otherThreadUrl.searchParams.get('workspace'), '/fixture/other-workspace');
    assert.equal(otherThreadUrl.searchParams.get('thread'), fixture.hosts[0].otherWorkspaceThreads[0].id);

    await page.locator('#workspaceInput').fill('/fixture/workspace');
    await page.locator('#workspaceInput').press('Enter');
    await waitForText(page, '#threadTitle', 'Fixture active session');
    assert.equal(await page.locator('.thread-row').count(), 1);
    assert.equal(await page.getByText('Fixture other workspace session', { exact: true }).count(), 0);

    const parallelPage = await context.newPage();
    parallelPage.on('pageerror', (error) => pageErrors.push(`parallel: ${error.message}`));
    await parallelPage.goto(otherThreadUrl.href);
    await waitForText(parallelPage, '#threadTitle', 'Fixture other workspace session');
    await waitForText(parallelPage, '#conversation', 'Other workspace fixture answer');
    assert.deepEqual(routeValues(parallelPage), {
      host: 'fixture-local',
      workspace: '/fixture/other-workspace',
      thread: fixture.hosts[0].otherWorkspaceThreads[0].id,
    });
    assert.match(await parallelPage.title(), /Fixture other workspace session — fixture-local — Codex Panel/);
    assert.deepEqual(routeValues(page), {
      host: 'fixture-local',
      workspace: '/fixture/workspace',
      thread: fixture.hosts[0].thread.id,
    });

    await parallelPage.locator('#hostSelect').selectOption('fixture-remote');
    await waitForText(parallelPage, '#threadTitle', 'Fixture remote session');
    assert.equal(routeValues(parallelPage).host, 'fixture-remote');
    assert.equal(routeValues(page).host, 'fixture-local');

    // Rename on the remote host, while the first tab stays on the local session.
    const remoteObserver = await context.newPage();
    await remoteObserver.goto(parallelPage.url());
    await waitForText(remoteObserver, '#threadTitle', 'Fixture remote session');
    await parallelPage.locator('#prompt').fill('Keep my unfinished prompt');
    const remoteUrl = parallelPage.url();
    parallelPage.once('dialog', (dialog) => dialog.accept('Renamed remote 会话'));
    await parallelPage.locator('#sessionSettings').click();
    await parallelPage.locator('#renameThread').click();
    await waitForText(parallelPage, '#threadTitle', 'Renamed remote 会话');
    await waitForText(remoteObserver, '#threadTitle', 'Renamed remote 会话');
    await waitForText(parallelPage, '.thread-row.selected', 'Renamed remote 会话');
    assert.match(await parallelPage.title(), /Renamed remote 会话/);
    assert.equal(parallelPage.url(), remoteUrl);
    assert.equal(await parallelPage.locator('#prompt').inputValue(), 'Keep my unfinished prompt');
    assert.equal(fakeServers[0].requests.filter((request) => request.method === 'thread/name/set').length, 0);
    assert.deepEqual(fakeServers[1].requests.find((request) => request.method === 'thread/name/set').params, {
      threadId: fixture.hosts[1].thread.id, name: 'Renamed remote 会话',
    });
    await parallelPage.reload();
    await waitForText(parallelPage, '#threadTitle', 'Renamed remote 会话');
    assert.equal(await parallelPage.locator('#prompt').inputValue(), 'Keep my unfinished prompt');
    parallelPage.once('dialog', (dialog) => dialog.dismiss());
    await parallelPage.locator('#sessionSettings').click();
    await parallelPage.locator('#renameThread').click();
    parallelPage.once('dialog', (dialog) => dialog.accept('   '));
    await parallelPage.locator('#sessionSettings').click();
    await parallelPage.locator('#renameThread').click();
    await waitForText(parallelPage, '#notice', 'Enter a session name');
    assert.equal(fakeServers[1].requests.filter((request) => request.method === 'thread/name/set').length, 1);
    fakeServers[1].failNextRename = true;
    parallelPage.once('dialog', (dialog) => dialog.accept('Rejected name'));
    await parallelPage.locator('#sessionSettings').click();
    await parallelPage.locator('#renameThread').click();
    await waitForText(parallelPage, '#notice', 'Fixture rename failed');
    await waitForText(parallelPage, '#threadTitle', 'Renamed remote 会话');
    parallelPage.once('dialog', (dialog) => dialog.accept('Fixture remote session'));
    await parallelPage.locator('#sessionSettings').click();
    await parallelPage.locator('#renameThread').click();
    await waitForText(parallelPage, '#threadTitle', 'Fixture remote session');
    await remoteObserver.close();
    await parallelPage.locator('#prompt').fill('');

    await page.reload();
    await waitForText(page, '#threadTitle', 'Fixture active session');
    await waitForText(page, '#sessionStatus', 'Working');
    assert.deepEqual(routeValues(page), {
      host: 'fixture-local',
      workspace: '/fixture/workspace',
      thread: fixture.hosts[0].thread.id,
    });
    assert.equal(await page.locator('.item-commandExecution').count(), 0);
    await parallelPage.close();

    const local = fakeServers[0];
    assert.equal(local.initializedNotifications, 1);
    const initialize = local.requests.find((request) => request.method === 'initialize');
    assert.equal(initialize?.params?.clientInfo?.name, 'codex_panel');
    const historyRead = local.requests.find((request) => request.method === 'thread/turns/list');
    assert.deepEqual({
      limit: historyRead?.params?.limit,
      sortDirection: historyRead?.params?.sortDirection,
      itemsView: historyRead?.params?.itemsView,
    }, {
      limit: 10,
      sortDirection: 'desc',
      itemsView: 'summary',
    });

    const { liveTurn } = fixture.hosts[0];
    assert.equal((await page.locator('#send').textContent()).trim(), 'Steer');
    await page.locator('#prompt').fill(liveTurn.steer.text);
    await page.locator('#send').click();
    await waitForItemLabel(page, liveTurn.steer.text, 'You · steer pending');
    await waitFor(() => local.pendingTurnSteer, 'Panel did not send the fixture steer');
    local.acceptTurnSteer();
    await waitForItemLabel(page, liveTurn.steer.text, 'You · steer accepted');

    local.startCommandActivity();
    const command = page.locator('.item-commandExecution').last();
    await command.waitFor();
    const steerBeforeCommand = await page.evaluate((text) => {
      const items = [...document.querySelectorAll('#conversation > .item')];
      return items.findIndex((item) => item.classList.contains('item-userMessage') && item.textContent.includes(text))
        < items.findIndex((item) => item.classList.contains('item-commandExecution'));
    }, liveTurn.steer.text);
    assert.equal(steerBeforeCommand, true, 'Accepted steer must stay before the tool activity that followed it');
    await waitForText(page, '.item-commandExecution .tool-preview', 'fixture output line 2');
    await command.locator('summary').click();
    await waitForText(page, '.item-commandExecution details pre', 'fixture output line 1');
    assert.equal(await command.locator('details').getAttribute('open'), '');

    const beforeUpdate = await placeCommandInViewport(page);
    await new Promise((resolve) => setTimeout(resolve, 550));
    local.appendCommandOutput();
    await waitForText(page, '.item-commandExecution .tool-preview', 'fixture output line 5');
    const afterUpdate = await commandViewportPosition(page);
    assert.ok(Math.abs(afterUpdate.scrollTop - beforeUpdate.scrollTop) <= 2, 'Tool update moved conversation scroll');
    assert.ok(Math.abs(afterUpdate.commandTop - beforeUpdate.commandTop) <= 2, 'Tool update moved the open command');
    assert.equal(await page.locator('.item-commandExecution details').last().getAttribute('open'), '');
    local.finishCommandActivity();
    const preview = await command.locator('.tool-preview').textContent();
    assert.doesNotMatch(preview, /fixture output line 1/);

    local.completeTurn();
    await waitForText(page, '#sessionStatus', 'Idle');
    await waitForText(page, '#conversation', 'Fixture turn finished');
    assert.equal(await page.locator('.item-commandExecution details').last().getAttribute('open'), '');
    assert.equal((await userMessages(page)).filter((text) => text === liveTurn.steer.text).length, 1);

    await page.locator('#hostSelect').selectOption('fixture-remote');
    await waitForText(page, '#threadTitle', 'Fixture remote session');
    await waitForText(page, '#conversation', 'Remote fixture answer');

    await page.locator('#hostSelect').selectOption('fixture-local');
    await waitForText(page, '#threadTitle', 'Fixture active session');
    await waitForText(page, '#sessionStatus', 'Idle');
    assert.deepEqual(await userMessages(page), [
      'Recent persisted prompt',
      'Newest fixture prompt',
      liveTurn.steer.text,
    ]);
    assert.equal(await page.locator('#conversation').getByText('Old cached prompt that must disappear').count(), 0);
    await waitForText(page, '#conversation', 'Fixture turn finished');

    await page.reload();
    await waitForText(page, '#threadTitle', 'Fixture active session');
    await waitForText(page, '#sessionStatus', 'Idle');
    assert.deepEqual(await userMessages(page), [
      'Recent persisted prompt',
      'Newest fixture prompt',
      liveTurn.steer.text,
    ]);
    await page.locator('.item-commandExecution').waitFor();

    const { newTurn } = fixture.hosts[0];
    assert.equal((await page.locator('#send').textContent()).trim(), 'Send');
    await page.locator('#prompt').fill(newTurn.text);
    await page.locator('#send').click();
    await waitForItemLabel(page, newTurn.text, 'You · sending');
    await waitFor(() => local.pendingTurnStart, 'Panel did not send the fixture turn/start');
    assert.equal((await userMessages(page)).filter((text) => text === newTurn.text).length, 1);
    local.acceptTurnStart();
    await waitForText(page, '#sessionStatus', 'Working');
    await waitForItemLabel(page, newTurn.text, 'You');
    assert.equal((await userMessages(page)).filter((text) => text === newTurn.text).length, 1);
    local.completeNewTurn();
    await waitForText(page, '#sessionStatus', 'Idle');
    await waitForText(page, '#conversation', newTurn.agentMessage.text);

    await page.reload();
    await waitForText(page, '#threadTitle', 'Fixture active session');
    await waitForText(page, '#sessionStatus', 'Idle');
    await waitForText(page, '#conversation', newTurn.agentMessage.text);
    assert.equal((await userMessages(page)).filter((text) => text === newTurn.text).length, 1);
    assert.equal((await userMessages(page)).filter((text) => text === liveTurn.steer.text).length, 1);
    const imageLink = page.getByRole('link', { name: 'fixture-panel.png' });
    await imageLink.waitFor();
    assert.match(await imageLink.getAttribute('href'), /^\/api\/images\//);
    await imageLink.click();
    await page.locator('#imageDialog[open]').waitFor();
    await page.waitForFunction(() => document.querySelector('#expandedImage')?.naturalWidth === 1);
    assert.match(await page.locator('#imageDialogCaption').textContent(), /fixture-panel\.png · 1 × 1/);
    assert.ok(local.requests.some((request) => (
      request.method === 'fs/readFile' && request.params.path === newTurn.image.path
    )), 'Image click did not read through the selected fake host');
    await page.locator('#closeImageDialog').click();

    const remote = fakeServers[1];
    remote.holdNextThreadList();
    await page.locator('#hostSelect').selectOption('fixture-remote');
    await waitFor(() => remote.pendingThreadList, 'Remote thread/list was not held');
    await page.locator('#hostSelect').selectOption('fixture-local');
    await waitForText(page, '#threadTitle', 'Fixture active session');
    remote.releaseThreadList();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await page.locator('#hostSelect').inputValue(), 'fixture-local');
    assert.equal((await page.locator('#threadTitle').textContent()).trim(), 'Fixture active session');
    await waitForText(page, '#conversation', newTurn.agentMessage.text);

    const initializationCount = local.initializedNotifications;
    const resumeCount = local.requests.filter((request) => request.method === 'thread/resume').length;
    local.dropConnections();
    await waitForText(page, '#hostStatus', 'App Server offline');
    await waitFor(() => local.initializedNotifications > initializationCount, 'Panel did not reconnect to the fake App Server', 5000);
    await waitForText(page, '#hostStatus', 'App Server connected');
    await waitFor(
      () => local.requests.filter((request) => request.method === 'thread/resume').length > resumeCount,
      'Panel did not resume the selected session after App Server reconnect',
    );
    await waitForText(page, '#threadTitle', 'Fixture active session');
    await waitForText(page, '#conversation', newTurn.agentMessage.text);

    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 520 },
      isMobile: true,
      hasTouch: true,
    });
    const mobilePage = await mobileContext.newPage();
    mobilePage.on('pageerror', (error) => pageErrors.push(`mobile: ${error.message}`));
    await mobilePage.goto(panel.url);
    await waitForText(mobilePage, '#threadTitle', 'Fixture active session');
    assert.notEqual(await mobilePage.evaluate(() => document.activeElement?.id), 'prompt');
    const collapsedWidth = await mobilePage.locator('.composer-wrap').evaluate((element) => element.getBoundingClientRect().width);
    assert.ok(collapsedWidth <= 80, `Mobile composer should be collapsed, got ${collapsedWidth}px`);
    const mobileScroll = await mobilePage.locator('#conversation').evaluate((element) => {
      const maximum = element.scrollHeight - element.clientHeight;
      element.scrollTop = Math.max(1, Math.floor(maximum / 2));
      return { maximum, top: element.scrollTop };
    });
    assert.ok(mobileScroll.maximum > 0, 'Mobile fixture must have enough history to test scrolling');
    assert.ok(mobileScroll.top > 0, 'Mobile conversation did not scroll away from the top');

    await mobilePage.locator('#prompt').focus();
    await mobilePage.waitForFunction(() => document.activeElement?.id === 'prompt');
    const expandedWidth = await mobilePage.locator('.composer-wrap').evaluate((element) => element.getBoundingClientRect().width);
    assert.ok(expandedWidth > 300, `Mobile composer should expand on focus, got ${expandedWidth}px`);
    const focusedScroll = await mobilePage.locator('#conversation').evaluate((element) => element.scrollTop);
    assert.ok(Math.abs(focusedScroll - mobileScroll.top) <= 2, 'Focusing the mobile composer reset conversation scroll');

    await mobilePage.locator('#prompt').evaluate((element) => element.blur());
    await mobilePage.waitForFunction(() => document.activeElement?.id !== 'prompt');
    const collapsedAgainWidth = await mobilePage.locator('.composer-wrap').evaluate((element) => element.getBoundingClientRect().width);
    assert.ok(collapsedAgainWidth <= 80, `Mobile composer should collapse after blur, got ${collapsedAgainWidth}px`);
    const blurredScroll = await mobilePage.locator('#conversation').evaluate((element) => element.scrollTop);
    assert.ok(Math.abs(blurredScroll - mobileScroll.top) <= 2, 'Blurring the mobile composer reset conversation scroll');

    const catalog = fixture.workspaceCatalog;
    const template = fixture.hosts[0].otherWorkspaceThreads[0];
    for (let i = 0; i < catalog.count; i += 1) {
      local.hostFixture.otherWorkspaceThreads.push({
        ...structuredClone(template),
        id: `019d0000-0000-7000-8000-${String(9000 + i).padStart(12, '0')}`,
        name: `Catalog session ${i}`,
        cwd: `${catalog.pathPrefix}${i}/${catalog.folderName}`,
      });
    }
    const allCount = local.threadSummaries().length;
    await page.locator('#prompt').fill('Draft survives changing only the filter');
    await page.locator('#workspaceInput').fill('');
    await page.locator('#workspaceInput').press('Enter');
    await page.locator('#refreshThreads').click();
    await page.waitForFunction((count) => document.querySelectorAll('.thread-row').length === count, allCount);
    assert.equal(routeValues(page).workspace, '');
    assert.equal(await page.locator('#prompt').inputValue(), 'Draft survives changing only the filter');
    await page.locator('#threadSearch').fill('Catalog session 119');
    assert.equal(await page.locator('.thread-row').count(), 1);
    await page.locator('.thread-row').click();
    await waitForText(page, '#threadTitle', 'Catalog session 119');
    assert.equal(await page.locator('#workspaceInput').inputValue(), '');
    await page.locator('#threadSearch').fill('');
    assert.equal(await page.locator('.thread-row').count(), allCount);
    await page.reload();
    await waitForText(page, '#threadTitle', 'Catalog session 119');
    assert.equal(routeValues(page).workspace, '');
    assert.equal(await page.locator('.thread-row').count(), allCount);
    const allResumeCount = local.requests.filter((request) => request.method === 'thread/resume').length;
    local.dropConnections();
    await waitFor(() => local.requests.filter((request) => request.method === 'thread/resume').length > allResumeCount,
      'Global view did not restore after daemon reconnect');
    await waitForText(page, '#threadTitle', 'Catalog session 119');
    assert.equal(await page.locator('#workspaceInput').inputValue(), '');
    assert.equal(await page.locator('.thread-row').count(), allCount);

    await page.locator('#hostSelect').selectOption('fixture-remote');
    await waitForText(page, '#threadTitle', 'Fixture remote session');
    assert.equal(await page.locator('.thread-row').count(), 1);
    await page.locator('#hostSelect').selectOption('fixture-local');
    await waitForText(page, '#threadTitle', 'Catalog session 119');
    assert.equal(await page.locator('#workspaceInput').inputValue(), '');
    assert.equal(await page.locator('.thread-row').count(), allCount);

    const readsBeforeBrowse = local.requests.filter((request) => /thread\/(resume|read|turns\/list)/.test(request.method)).length;
    await page.locator('#browseWorkspaces').click();
    assert.equal(await page.locator('.workspace-chip').count(), allCount);
    assert.ok(await page.locator('#workspaceList').evaluate((element) => element.scrollHeight > element.clientHeight));
    await page.locator('#workspaceSearch').fill('team-119/');
    assert.equal(await page.locator('.workspace-chip').count(), 1);
    assert.match(await page.locator('.workspace-chip').textContent(), /team-119\/project.*1 session/);
    assert.equal(local.requests.filter((request) => /thread\/(resume|read|turns\/list)/.test(request.method)).length, readsBeforeBrowse,
      'Browsing folders must not preload their sessions');
    await page.locator('.workspace-chip').click();
    assert.equal(await page.locator('#workspaceInput').inputValue(), `${catalog.pathPrefix}119/${catalog.folderName}`);
    assert.equal(await page.locator('.thread-row').count(), 1);
    await page.locator('#allWorkspaces').click();
    assert.equal(await page.locator('.thread-row').count(), allCount);
    await page.locator('#workspaceInput').fill('/fixture/not-yet-used');
    await page.locator('#workspaceInput').press('Enter');
    assert.equal(routeValues(page).workspace, '/fixture/not-yet-used');
    assert.equal(await page.locator('.thread-row').count(), 0);

    await mobilePage.locator('#openSidebar').click();
    await mobilePage.locator('#refreshThreads').click();
    await mobilePage.waitForFunction((count) => document.querySelectorAll('#workspaceOptions option').length === count, allCount);
    await mobilePage.locator('#browseWorkspaces').click();
    const pickerBox = await mobilePage.locator('#workspaceDialog').boundingBox();
    assert.ok(pickerBox.width > 340 && pickerBox.height > 400, 'Mobile picker should use the available screen');
    assert.ok(pickerBox.x >= 0 && pickerBox.x + pickerBox.width <= 390);
    await mobilePage.locator('#workspaceSearch').fill('team-119/');
    assert.equal(await mobilePage.locator('.workspace-chip').count(), 1);
    assert.ok((await mobilePage.locator('.workspace-chip').boundingBox()).height >= 44);
    await mobilePage.locator('.workspace-chip').click();
    assert.equal(await mobilePage.locator('.thread-row').count(), 1);
    await mobilePage.locator('#browseWorkspaces').click();
    await mobilePage.locator('#pickerAllWorkspaces').click();
    assert.equal(await mobilePage.locator('#workspaceInput').inputValue(), '');
    assert.equal(await mobilePage.locator('.thread-row').count(), allCount);
    await mobileContext.close();

    const imagePage = await context.newPage();
    imagePage.on('pageerror', (error) => pageErrors.push(`images: ${error.message}`));
    const imageRoute = `${panel.url}/?host=fixture-remote&workspace=%2Ffixture%2Fremote&thread=${fixture.hosts[1].thread.id}`;
    await imagePage.goto(imageRoute);
    await waitForText(imagePage, '#threadTitle', 'Fixture remote session');
    await imagePage.waitForFunction(() => !document.querySelector('#attachImage').disabled);
    const imageFile = { name: fixture.imagePrompt.name, mimeType: 'image/png', buffer: Buffer.from(fixture.imagePrompt.url.split(',')[1], 'base64') };
    const waitImages = async (count) => imagePage.waitForFunction((expected) => (
      document.querySelectorAll('#attachments .attachment').length === expected && !document.querySelector('#attachImage').disabled
    ), count);
    await imagePage.locator('#prompt').fill('Describe the attached image');
    await imagePage.locator('#imageFiles').setInputFiles(imageFile);
    await waitImages(1);
    assert.equal(await imagePage.locator('#attachments img').evaluate((element) => element.naturalWidth), 1);
    await imagePage.locator('#imageFiles').setInputFiles(Array(20).fill(imageFile));
    await waitForText(imagePage, '#notice', 'up to 20 images');
    await waitImages(1);
    const limitError = await imagePage.evaluate(async () => {
      const { prepareImages } = await import('/image-input.js');
      try { await prepareImages([{ size: 500 * 1024 * 1024 + 1 }], []); }
      catch (error) { return error.message; }
    });
    assert.match(limitError, /500 MB or less/);
    await waitImages(1);
    await imagePage.locator('#imageFiles').setInputFiles({ name: 'bad.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') });
    await waitForText(imagePage, '#notice', 'Use PNG');
    await waitImages(1);
    await imagePage.locator('#imageFiles').setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not an image') });
    await waitForText(imagePage, '#notice', 'Cannot read image');
    await waitImages(1);
    await imagePage.reload();
    await waitForText(imagePage, '#threadTitle', 'Fixture remote session');
    await waitImages(1);
    assert.equal(await imagePage.locator('#prompt').inputValue(), 'Describe the attached image');
    await imagePage.locator('#hostSelect').selectOption('fixture-local');
    await waitForText(imagePage, '#threadTitle', 'Choose or start a thread');
    await imagePage.locator('#workspaceInput').fill('/fixture/workspace');
    await imagePage.locator('#workspaceInput').press('Enter');
    await waitForText(imagePage, '#threadList', 'Fixture active session');
    await imagePage.locator('.thread-row').click();
    await waitForText(imagePage, '#threadTitle', 'Fixture active session');
    await waitImages(0);
    await imagePage.locator('#hostSelect').selectOption('fixture-remote');
    await waitForText(imagePage, '#threadTitle', 'Fixture remote session');
    await waitImages(1);
    await imagePage.getByRole('button', { name: `Remove ${fixture.imagePrompt.name}`, exact: true }).click();
    await waitImages(0);
    for (const type of ['paste', 'drop']) {
      await imagePage.evaluate(({ url, type }) => {
        const bytes = Uint8Array.from(atob(url.split(',')[1]), (char) => char.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], `${type}.png`, { type: 'image/png' }));
        const target = document.querySelector(type === 'paste' ? '#prompt' : '#composer');
        target.dispatchEvent(type === 'paste'
          ? new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true })
          : new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
      }, { url: fixture.imagePrompt.url, type });
      await waitImages(type === 'paste' ? 1 : 2);
    }
    await imagePage.getByRole('button', { name: 'Remove drop.png', exact: true }).click();
    await waitImages(1);
    await imagePage.evaluate(() => {
      window.originalImagePut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (String(key).startsWith('send:')) throw new DOMException('Storage full', 'QuotaExceededError');
        return window.originalImagePut.call(this, value, key);
      };
    });
    const requestsBeforeQuotaFailure = remote.requests.filter((request) => request.method === 'turn/start').length;
    await imagePage.locator('#send').click();
    await waitForText(imagePage, '#notice', 'Cannot save images for sending');
    await waitImages(1);
    assert.equal(remote.requests.filter((request) => request.method === 'turn/start').length, requestsBeforeQuotaFailure);
    await imagePage.evaluate(() => { IDBObjectStore.prototype.put = window.originalImagePut; });
    remote.imageReplyMode = 'reject';
    await imagePage.locator('#send').click();
    await waitForText(imagePage, '#notice', 'Fixture image rejected');
    await waitImages(1);
    assert.equal(await imagePage.locator('#prompt').inputValue(), 'Describe the attached image');
    remote.imageReplyMode = 'accept';
    await imagePage.locator('#send').click();
    await waitImages(0);
    await waitForText(imagePage, '#conversation', 'Describe the attached image');
    assert.equal(local.requests.filter((request) => request.params?.input?.some((entry) => ['image', 'localImage'].includes(entry.type))).length, 0);
    const sentImage = remote.requests.filter((request) => request.method === 'turn/start').at(-1);
    assert.equal(sentImage.params.input[0].text, 'Describe the attached image');
    assert.equal(sentImage.params.input[1].type, 'localImage');
    assert.ok(sentImage.params.input[1].path.startsWith(remote.uploadDirectory));
    assert.equal(sentImage.params.input[2].text, UPLOAD_NOTE);
    await imagePage.reload();
    await waitForText(imagePage, '#threadTitle', 'Fixture remote session');
    await waitImages(0);
    assert.equal(await imagePage.locator('#prompt').inputValue(), '');
    assert.equal((await userMessages(imagePage)).filter((text) => text.includes('Describe the attached image')).length, 1);
    assert.equal(await imagePage.locator('#conversation').textContent().then((text) => text.includes('base64,')), false);
    await imagePage.locator('.agent-image-load').first().click();
    await imagePage.waitForFunction(() => document.querySelector('.agent-image-body img')?.naturalWidth === 1);

    remote.broadcast('turn/started', { threadId: fixture.hosts[1].thread.id, turn: { id: 'image-active', status: 'inProgress', items: [] } });
    await waitForText(imagePage, '#send', 'Steer');
    await imagePage.locator('#imageFiles').setInputFiles(imageFile);
    await waitImages(1);
    await imagePage.locator('#send').click();
    await waitImages(0);
    await waitForText(imagePage, '#send', 'Send');
    const imageSteer = remote.requests.filter((request) => request.method === 'turn/steer').at(-1).params.input;
    assert.equal(imageSteer[0].type, 'localImage');
    assert.ok(imageSteer[0].path.startsWith(remote.uploadDirectory));
    assert.equal(imageSteer[1].text, UPLOAD_NOTE);
    await imagePage.reload();
    await waitForText(imagePage, '#threadTitle', 'Fixture remote session');
    await waitImages(0);
    assert.equal((await userMessages(imagePage)).filter((text) => text.startsWith('[Attached image]')).length, 1,
      'Accepted image steer must appear once after reload');

    await imagePage.locator('#imageFiles').setInputFiles(imageFile);
    await waitImages(1);
    remote.imageReplyMode = 'hold';
    await imagePage.locator('#send').click();
    await waitFor(() => remote.pendingImageSend, 'Image send was not held');
    const requestsBeforeReload = remote.requests.filter((request) => request.method === 'turn/start').length;
    await imagePage.reload();
    await waitForText(imagePage, '#notice', 'not sent again automatically');
    await waitImages(1);
    assert.equal(remote.requests.filter((request) => request.method === 'turn/start').length, requestsBeforeReload);
    remote.acceptImageSend();
    await imagePage.close();

    const newImagePage = await context.newPage();
    newImagePage.on('pageerror', (error) => pageErrors.push(`new images: ${error.message}`));
    await newImagePage.goto(`${panel.url}/?host=fixture-remote&workspace=%2Ffixture%2Ffresh`);
    await newImagePage.waitForFunction(() => !document.querySelector('#attachImage').disabled);
    await newImagePage.locator('#imageFiles').setInputFiles(Array(20).fill(imageFile));
    await newImagePage.waitForFunction(() => document.querySelectorAll('.attachment').length === 20 && !document.querySelector('#send').disabled);
    await newImagePage.setViewportSize({ width: 390, height: 700 });
    await newImagePage.locator('#prompt').focus();
    const attachmentBox = await newImagePage.locator('#attachments').boundingBox();
    assert.ok(attachmentBox.width < 390 && attachmentBox.height > 60);
    await newImagePage.locator('#prompt').blur();
    assert.equal(await newImagePage.locator('#attachments').isVisible(), false);
    await newImagePage.locator('#prompt').focus();
    remote.imageReplyMode = 'accept';
    await newImagePage.locator('#send').click();
    await waitForText(newImagePage, '#threadTitle', 'Fixture new image session');
    await newImagePage.waitForFunction(() => document.querySelectorAll('.attachment').length === 0 && !document.querySelector('#send').disabled, null, { timeout: 5000 }).catch(async (error) => {
      throw new Error(`${error.message}: ${await newImagePage.locator('#notice').textContent()} ${await newImagePage.locator('#draftStatus').textContent()}`);
    });
    const uploadedInput = remote.requests.filter((request) => request.method === 'turn/start').at(-1).params.input;
    assert.equal(uploadedInput.filter((entry) => entry.type === 'localImage').length, 20);
    assert.equal(uploadedInput.at(-1).text, UPLOAD_NOTE);
    assert.ok(JSON.stringify(uploadedInput).length < 10000, 'Prompt carries paths, never original image bytes');
    await newImagePage.goto(`${panel.url}/?host=fixture-remote&workspace=%2Ffixture%2Ffresh`);
    await newImagePage.waitForFunction(() => !document.querySelector('#attachImage').disabled);
    assert.equal(await newImagePage.locator('.attachment').count(), 0, 'New-session source image draft must clear after send');
    await newImagePage.close();

    // Normal agent Markdown images must work live and after summary-only reload,
    // with lazy bytes fetched from the owning remote host, not this machine.
    const archivePage = await context.newPage();
    archivePage.on('pageerror', (error) => pageErrors.push(`archive/images: ${error.message}`));
    const archiveId = '019d0000-0000-7000-8000-000000009999';
    const archiveRoute = `${panel.url}/?host=fixture-remote&workspace=%2Ffixture%2Ffresh&thread=${archiveId}`;
    await archivePage.goto(archiveRoute);
    await waitForText(archivePage, '#threadTitle', 'Fixture new image session');
    await archivePage.waitForFunction(() => !document.querySelector('#renameThread').disabled);
    const displayItem = { type: 'agentMessage', id: 'normal-image-message', text: fixture.imageDisplay.text };
    const linkItem = { type: 'agentMessage', id: 'external-link-message', text: fixture.linkNavigation.text };
    const displayTurn = { id: 'normal-image-turn', status: 'completed', items: [displayItem, linkItem] };
    remote.imageTurns.unshift({ threadId: archiveId, turn: displayTurn });
    const remoteImageReads = () => remote.requests.filter((request) => request.method === 'fs/readFile' && request.params.path === fixture.imageDisplay.path).length;
    remote.broadcast('item/completed', { threadId: archiveId, turnId: displayTurn.id, item: displayItem });
    await archivePage.getByRole('link', { name: 'Normal session photo' }).waitFor();
    assert.equal(remoteImageReads(), 0);
    await archivePage.getByRole('link', { name: 'Normal session photo' }).click();
    await archivePage.waitForFunction(() => document.querySelector('#expandedImage').naturalWidth === 1);
    assert.equal(remoteImageReads(), 1);
    await archivePage.locator('#closeImageDialog').click();
    remote.broadcast('item/completed', { threadId: archiveId, turnId: displayTurn.id, item: linkItem });
    const externalLink = archivePage.getByRole('link', { name: 'External guide', exact: true });
    await externalLink.waitFor();
    assert.equal(await externalLink.getAttribute('target'), '_blank');
    assert.equal(await externalLink.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await archivePage.getByRole('link', { name: 'Other external', exact: true }).getAttribute('target'), '_blank');
    for (const name of ['Panel home', 'In-page anchor']) {
      assert.equal(await archivePage.getByRole('link', { name, exact: true }).getAttribute('target'), null);
    }
    assert.equal(await archivePage.locator('a.local-image-link').filter({ hasText: 'Normal session photo' }).getAttribute('target'), null);
    await context.route(fixture.linkNavigation.url, (route) => route.fulfill({ contentType: 'text/html', body: '<title>External guide fixture</title><p>External page</p>' }));
    await archivePage.locator('#prompt').fill('Do not lose this draft to a link');
    const originalRoute = archivePage.url();
    const popupPromise = archivePage.waitForEvent('popup');
    await externalLink.click();
    const popup = await popupPromise;
    await popup.waitForLoadState('domcontentloaded');
    assert.equal(popup.url(), fixture.linkNavigation.url);
    assert.equal(await popup.evaluate(() => window.opener === null), true);
    assert.equal(await popup.evaluate(() => document.referrer), '');
    assert.equal(archivePage.url(), originalRoute);
    assert.equal(await archivePage.locator('#prompt').inputValue(), 'Do not lose this draft to a link');
    await popup.close();
    await archivePage.reload();
    assert.equal(await externalLink.getAttribute('target'), '_blank', 'History reload must keep external links in new tabs');
    await archivePage.getByRole('link', { name: 'Normal session photo' }).click();
    await archivePage.waitForFunction(() => document.querySelector('#expandedImage').naturalWidth === 1);
    await archivePage.locator('#closeImageDialog').click();
    assert.equal(local.requests.filter((request) => request.method === 'fs/readFile' && request.params.path === fixture.imageDisplay.path).length, 0);

    const follower = await context.newPage();
    follower.on('pageerror', (error) => pageErrors.push(`archive follower: ${error.message}`));
    await follower.goto(archiveRoute);
    await waitForText(follower, '#threadTitle', 'Fixture new image session');
    await follower.waitForFunction(() => !document.querySelector('#renameThread').disabled);
    await archivePage.locator('#prompt').fill('Keep this draft when archived');
    await follower.locator('#prompt').fill('Keep this draft when archived');
    const archiveButton = archivePage.getByRole('button', { name: 'Archive Fixture new image session', exact: true });
    assert.equal(await archivePage.locator('.chat-header #archiveThread').count(), 0);
    assert.equal(await archivePage.locator('#sessionDialog #archiveThread').count(), 1);
    archivePage.once('dialog', (dialog) => dialog.dismiss());
    await archivePage.locator('#sessionSettings').click();
    await archiveButton.click();
    assert.equal(remote.archived.has(archiveId), false);
    remote.failNextArchive = true;
    archivePage.once('dialog', (dialog) => dialog.accept());
    await archivePage.locator('#sessionSettings').click();
    await archiveButton.click();
    await waitForText(archivePage, '#notice', 'Fixture archive failed');
    assert.equal(await archivePage.locator('#prompt').inputValue(), 'Keep this draft when archived');
    archivePage.once('dialog', (dialog) => dialog.accept());
    await archivePage.locator('#sessionSettings').click();
    await archiveButton.click();
    await waitForText(archivePage, '#threadTitle', 'Choose or start a thread');
    assert.equal(await archivePage.locator('#archiveThread').isVisible(), false);
    await waitForText(follower, '#threadTitle', 'Choose or start a thread');
    await archivePage.waitForFunction(() => document.querySelectorAll('.thread-row').length === 0);
    assert.equal(new URL(archivePage.url()).searchParams.has('thread'), false);
    assert.equal(remote.archived.has(archiveId), true);
    assert.equal(local.requests.some((request) => request.method === 'thread/archive'), false);
    await archivePage.reload();
    await waitForText(archivePage, '#hostStatus', 'connected');
    await waitForText(archivePage, '#workspaceStatus', '0 sessions');
    remote.holdNextThreadList();
    await archivePage.locator('#refreshThreads').click();
    await waitFor(() => remote.pendingThreadList, 'Active-list refresh was not held');
    await archivePage.locator('#showArchived').check();
    const restoreButton = archivePage.getByRole('button', { name: 'Restore Fixture new image session', exact: true });
    await restoreButton.waitFor();
    remote.releaseThreadList();
    await archivePage.locator('#hostSelect').selectOption('fixture-local');
    await waitForText(archivePage, '#threadList', 'No archived sessions');
    await archivePage.locator('#hostSelect').selectOption('fixture-remote');
    await restoreButton.waitFor();
    assert.equal(await archivePage.locator('#threadTitle').textContent(), 'Choose or start a thread');
    assert.equal(await archivePage.locator('a.thread-row').count(), 0, 'Archived sessions cannot resume accidentally');
    await restoreButton.click();
    await restoreButton.waitFor({ state: 'detached' });
    await archivePage.locator('#showArchived').uncheck();
    await archivePage.locator('a.thread-row').click();
    await waitForText(archivePage, '#threadTitle', 'Fixture new image session');
    await archivePage.waitForFunction(() => !document.querySelector('#renameThread').disabled);
    assert.equal(await archivePage.locator('#prompt').inputValue(), 'Keep this draft when archived');
    await archivePage.getByRole('link', { name: 'Normal session photo' }).waitFor();
    assert.equal(remote.archived.has(archiveId), false);
    await follower.locator('a.thread-row').waitFor();
    await archivePage.setViewportSize({ width: 390, height: 700 });
    await archivePage.locator('#sessionSettings').click();
    assert.equal(await archiveButton.isVisible(), true);
    await archivePage.locator('#closeSessionDialog').click();
    assert.equal(await archivePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await archivePage.locator('#openSidebar').click();
    assert.equal(await archivePage.locator('#threadList .thread-restore').count(), 0);
    await archivePage.close();
    await follower.close();
    assert.deepEqual(pageErrors, [], `Browser errors while running ${name}`);
  });

  for (const timing of ['ack-only', 'native-before-ack', 'native-after-ack', 'ack-with-activity']) {
    test(`steer timeline ${timing} with App Server ${version} fixture`, { timeout: 30000 }, async (t) => {
      const directory = await mkdtemp(path.join(tmpdir(), 'codex-panel-steer-'));
      const fakeServers = fixture.hosts.map((host) => new FakeCodexAppServer(fixture, host));
      let panel;
      let browser;
      t.after(async () => {
        await browser?.close();
        await stopPanel(panel);
        await Promise.all(fakeServers.map((server) => server.close()));
        await rm(directory, { recursive: true, force: true });
      });
      await Promise.all(fakeServers.map((server) => server.listen()));
      panel = await startPanel({ fixture, fakeServers, directory });
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(panel.url);
      await waitForText(page, '#sessionStatus', 'Working');
      await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
      const local = fakeServers[0];
      const { thread, liveTurn } = local.hostFixture;
      const timeline = fixture.steerTimeline;
      const base = { threadId: thread.id, turnId: liveTurn.turnId };
      const emit = (item) => local.broadcast('item/completed', { ...base, item });
      emit({ ...liveTurn.command, id: timeline.earlierToolId });
      emit(timeline.before);
      await waitForText(page, '#conversation', timeline.before.text);
      await page.locator('#prompt').fill(liveTurn.steer.text);
      await page.locator('#send').click();
      await waitForItemLabel(page, liveTurn.steer.text, 'You · steer pending');
      await waitFor(() => local.pendingTurnSteer, 'Missing steer request');
      const native = { id: timeline.nativeId, type: 'userMessage', content: [{ type: 'text', text: liveTurn.steer.text }] };
      if (timing === 'native-before-ack') emit(native);
      local.acceptTurnSteer();
      if (timing === 'ack-with-activity') {
        local.startCommandActivity();
        emit(timeline.after);
      }
      await waitForItemLabel(page, liveTurn.steer.text, 'You · steer accepted');
      if (timing === 'native-after-ack') emit(native);
      if (timing !== 'ack-with-activity') {
        local.startCommandActivity();
        emit(timeline.after);
      }
      await waitForText(page, '#conversation', timeline.after.text);
      const checkOrder = async (completed = false) => {
        await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
        const actual = await page.evaluate(({ turnId, steer }) => [...document.querySelectorAll('#conversation > .item')]
          .filter((item) => item.dataset.renderKey?.includes(`\n${turnId}\n`))
          .map((item) => item.classList.contains('item-userMessage') && item.textContent.includes(steer)
            ? 'steer' : item.dataset.renderKey.split('\n').at(-1)), { turnId: liveTurn.turnId, steer: liveTurn.steer.text });
        const user = local.hostFixture.history.completedNewestFirst[0].items[0];
        assert.deepEqual(actual, [user.id, timeline.earlierToolId, timeline.before.id, 'steer', liveTurn.command.id, timeline.after.id,
          ...(completed ? [liveTurn.agentMessage.id] : [])], `${timing}: timeline changed`);
        assert.equal((await userMessages(page)).filter((text) => text === liveTurn.steer.text).length, 1);
      };
      await checkOrder();
      local.finishCommandActivity();
      // Summary history omits tools and may omit the steer; keep commentary.
      local.hostFixture.history.completedNewestFirst[0].items.splice(1, 0, timeline.before,
        ...(timing.startsWith('native-') ? [native] : []), timeline.after);
      local.completeTurn();
      await waitForText(page, '#sessionStatus', 'Idle');
      await checkOrder(true);
      await page.locator('#hostSelect').selectOption('fixture-remote');
      await waitForText(page, '#threadTitle', 'Fixture remote session');
      await page.locator('#hostSelect').selectOption('fixture-local');
      await waitForText(page, '#sessionStatus', 'Idle');
      await checkOrder(true);
      await page.reload();
      await waitForText(page, '#sessionStatus', 'Idle');
      await checkOrder(true);
      assert.deepEqual(errors, []);
    });
  }

  test('live 0.155.1 timeline replay: summary IDs, delayed steer consumption, tools after commentary', { timeout: 30000 }, async (t) => {
    const replay = JSON.parse(await readFile(path.join(fixtureDirectory, 'codex-timeline-0.155.1.json'), 'utf8'));
    assert.equal(replay.recordedAgainst.appServerVersion, '0.155.1');
    const directory = await mkdtemp(path.join(tmpdir(), 'codex-panel-live-timeline-'));
    const fakeServers = fixture.hosts.map((host) => new FakeCodexAppServer(fixture, host));
    let panel;
    let browser;
    t.after(async () => {
      await browser?.close();
      await stopPanel(panel);
      await Promise.all(fakeServers.map((server) => server.close()));
      await rm(directory, { recursive: true, force: true });
    });
    await Promise.all(fakeServers.map((server) => server.listen()));
    panel = await startPanel({ fixture, fakeServers, directory });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(panel.url);
    await waitForText(page, '#sessionStatus', 'Working');
    await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
    const local = fakeServers[0];
    const { thread, liveTurn } = local.hostFixture;
    const base = { threadId: thread.id, turnId: liveTurn.turnId };
    const emit = (item) => local.broadcast('item/completed', { ...base, item });
    emit(replay.before);
    await waitForText(page, '#conversation', replay.before.text);
    await page.locator('#prompt').fill(liveTurn.steer.text);
    await page.locator('#send').click();
    await waitFor(() => local.pendingTurnSteer, 'Missing steer request');
    local.acceptTurnSteer();
    await waitForItemLabel(page, liveTurn.steer.text, 'You · steer accepted');
    emit({ ...liveTurn.command, id: 'before-native' });
    const native = { id: replay.nativeSteerId, type: 'userMessage', content: [{ type: 'text', text: liveTurn.steer.text, text_elements: [] }] };
    // The daemon takes the steer after another command, not when it acknowledges it.
    local.broadcast('item/started', { ...base, item: native });
    emit(native);
    emit({ ...liveTurn.command, id: 'after-native' });
    emit(replay.after);
    emit({ ...liveTurn.command, id: 'after-response' });
    await waitForText(page, '#conversation', replay.after.text);
    const user = local.hostFixture.history.initialNewestFirst[0].items[0];
    const summary = { id: liveTurn.turnId, status: 'inProgress', itemsView: 'summary', items: [
      { ...user, id: replay.summaryUserId }, { ...replay.after, id: replay.summaryAgentId },
    ] };
    local.hostFixture.history.initialNewestFirst[0] = summary;
    const check = async (keepCommentary) => {
      await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
      const actual = await page.evaluate(({ turnId, steer, before, after, first }) => (
        [...document.querySelectorAll('#conversation > .item')]
          .filter((item) => item.dataset.renderKey?.includes(`\n${turnId}\n`))
          .map((item) => item.textContent.includes(steer) ? 'steer'
            : item.textContent.includes(before) ? 'before'
              : item.textContent.includes(after) ? 'after'
                : item.textContent.includes(first) ? 'user' : item.dataset.renderKey.split('\n').at(-1))
      ), { turnId: liveTurn.turnId, steer: liveTurn.steer.text, before: replay.before.text,
        after: replay.after.text, first: user.content[0].text });
      assert.deepEqual(actual, ['user', ...(keepCommentary ? ['before'] : []), 'before-native', 'steer', 'after-native', 'after', 'after-response']);
    };
    await check(true);
    await page.locator('#hostSelect').selectOption('fixture-remote');
    await waitForText(page, '#threadTitle', 'Fixture remote session');
    await page.locator('#hostSelect').selectOption('fixture-local');
    await check(true);
    await page.reload();
    await check(false);
    // A normal daemon completion has no items. It must not reorder the timeline.
    local.broadcast('turn/completed', { threadId: thread.id, turn: { id: liveTurn.turnId, status: 'completed', items: [] } });
    await waitForText(page, '#sessionStatus', 'Idle');
    await check(false);
    assert.ok(local.requests.filter((request) => request.method === 'thread/turns/list')
      .every((request) => request.params.itemsView === 'summary'), 'History must remain lightweight');
    assert.deepEqual(errors, []);
  });
}
