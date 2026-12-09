import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { FakeCodexAppServer } from './helpers/fake-app-server.mjs';
import { startPanel, stopPanel } from './helpers/panel-harness.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/codex-app-server-0.153.2.json', import.meta.url)));
const questions = JSON.parse(await readFile(new URL('./fixtures/questions-0.162.1.json', import.meta.url)));
assert.equal(questions.recordedAgainst.appServerVersion, '0.162.1');
assert.equal(questions.fixtureSchemaVersion, 1);

class QuestionServer extends FakeCodexAppServer {
  constructor(host) {
    super(fixture, host);
    this.turn = { id: 'question-turn', status: 'inProgress', items: [
      { id: 'initial-user', type: 'userMessage', content: [{ type: 'text', text: 'Ask me a question' }] },
    ] };
    this.answerRequests = [];
    this.rejectAnswer = false;
    this.acceptOnly = false;
  }
  currentHistory() { return [structuredClone(this.turn)]; }
  handleMessage(socket, data) {
    const message = JSON.parse(String(data));
    if (!['turn/steer', 'turn/start'].includes(message.method)) return super.handleMessage(socket, data);
    this.answerRequests.push(message);
    if (this.rejectAnswer) {
      this.rejectAnswer = false;
      socket.send(JSON.stringify({ id: message.id, error: { code: -32000, message: 'Fixture send rejected' } }));
      return;
    }
    const item = { id: `answer-${this.answerRequests.length}`, type: 'userMessage', content: message.params.input, clientId: message.params.clientUserMessageId };
    if (this.acceptOnly) {
      this.pendingAnswer = item;
      this.reply(socket, message.id, { turnId: this.turn.id });
      return;
    }
    if (message.method === 'turn/start') this.turn = { id: 'answer-turn', status: 'inProgress', items: [item] };
    else this.turn.items.push(item);
    this.reply(socket, message.id, message.method === 'turn/start' ? { turn: this.turn } : { turnId: this.turn.id });
    this.broadcast('item/started', { threadId: this.hostFixture.thread.id, turnId: this.turn.id, item });
  }
  ask(item = questions.item) {
    this.turn.items.push(structuredClone(item));
    this.broadcast('item/completed', { threadId: this.hostFixture.thread.id, turnId: this.turn.id, item });
  }
}

test('ignore questions without answering: reload, tabs, hosts, restore and native resolution', { timeout: 30000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-question-ignore-'));
  const fakeServers = fixture.hosts.map(host => new QuestionServer(host));
  let panel, browser;
  t.after(async () => {
    await browser?.close(); await stopPanel(panel);
    await Promise.all(fakeServers.map(server => server.close()));
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all(fakeServers.map(server => server.listen()));
  panel = await startPanel({ fixture, fakeServers, directory });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage(), other = await context.newPage();
  const host = fixture.hosts[0], server = fakeServers[0];
  const url = target => `${panel.url}/?${new URLSearchParams({ host: target.id, workspace: target.defaultCwd, thread: target.thread.id })}`;
  server.ask();
  const errors = [];
  for (const tab of [page, other]) {
    tab.setDefaultTimeout(5000);
    tab.on('pageerror', error => errors.push(error.message));
    await tab.goto(url(host));
    await tab.locator('.question-card').waitFor();
  }
  const card = page.locator('.question-card').first();
  const typed = card.getByRole('textbox', { name: 'Any other detail? — typed answer', exact: true });
  await typed.fill('Preserve my answer');
  await page.locator('#prompt').fill('Preserve composer');
  await card.getByRole('button', { name: 'Ignore', exact: true }).click();
  for (const tab of [page, other]) {
    await tab.locator('.question-card.is-ignored').waitFor();
    assert.equal(await tab.getByRole('button', { name: 'Send answer', exact: true }).count(), 0);
  }
  await page.reload();
  await page.locator('.question-card.is-ignored').waitFor();
  await card.getByRole('button', { name: 'Show question' }).click();
  await other.locator('.question-card:not(.is-ignored)').waitFor();
  assert.equal(await typed.inputValue(), 'Preserve my answer');
  assert.equal(await page.locator('#prompt').inputValue(), 'Preserve composer');
  await card.getByRole('button', { name: 'Ignore', exact: true }).click();
  fakeServers[1].ask();
  await page.goto(url(fixture.hosts[1]));
  await page.locator('.question-card:not(.is-ignored)').waitFor();
  await page.goto(url(host));
  await page.locator('.question-card.is-ignored').waitFor();
  server.ask({ ...questions.item, id: 'new-question' });
  await page.locator('.question-card:not(.is-ignored)').waitFor();
  assert.equal(server.answerRequests.length, 0, 'ignore and restore must not send steers or start turns');
  assert.equal(fakeServers[1].answerRequests.length, 0);

  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('.question-card.is-ignored').getByRole('button', { name: 'Dismiss', exact: true }).click();
  assert.equal(await page.locator('.question-card.is-ignored').count(), 1, 'cancel keeps the old question');
  page.once('dialog', dialog => dialog.accept());
  await page.locator('.question-card.is-ignored').getByRole('button', { name: 'Dismiss', exact: true }).click();
  for (const tab of [page, other]) await tab.locator('.question-card.is-ignored').waitFor({ state: 'detached' });
  await page.reload();
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  assert.equal(await page.locator('.question-card').count(), 1, 'dismissed async question stays gone, new one remains');
  assert.equal(server.answerRequests.length, 0, 'async dismissal does not start or steer a turn');

  // Native request envelope follows the versioned 0.162.1 question experiment.
  const experiment = JSON.parse(await readFile(new URL('../experiments/fixtures/questions-0.162.1.json', import.meta.url)));
  const native = { id: 'native-ignore-test', method: 'item/tool/requestUserInput', params: {
    threadId: host.thread.id, turnId: server.turn.id, itemId: 'native-question-item',
    questions: experiment.questionTool.arguments.questions, isBlocking: true,
  } };
  const nativeResponses = [];
  for (const socket of server.server.clients) {
    socket.on('message', data => {
      const message = JSON.parse(String(data));
      if (message.id === native.id && !message.method) nativeResponses.push(message);
    });
    socket.send(JSON.stringify(native));
  }
  // Native requests are placed before async questions.
  const nativeForm = page.locator('.question-card[data-question-key^="native:"]');
  await nativeForm.waitFor();
  await nativeForm.getByRole('button', { name: 'Ignore', exact: true }).click();
  await nativeForm.getByText('No answer sent. Codex may still be waiting.').waitFor();
  await page.reload();
  await page.locator('.question-card.is-ignored[data-question-key^="native:"]').waitFor();
  assert.deepEqual(nativeResponses, [], 'ignore is not an RPC reply, decline or cancellation');
  server.broadcast('serverRequest/resolved', { threadId: host.thread.id, requestId: native.id });
  await nativeForm.waitFor({ state: 'detached' });
  // Even a reused request/item ID must not suppress a new turn's question.
  native.params.turnId = 'later-native-turn';
  for (const socket of server.server.clients) socket.send(JSON.stringify(native));
  await page.locator('.question-card:not(.is-ignored)[data-question-key^="native:"]').waitFor();
  page.once('dialog', dialog => dialog.accept());
  await nativeForm.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await nativeForm.waitFor({ state: 'detached' });
  assert.deepEqual(nativeResponses.map(message => message.result), [{ answers: {} }]);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: '/tmp/codex-panel-question-ignore-mobile.png', animations: 'disabled' });
  assert.deepEqual(errors, []);
});

test('structured async questions: live options, stable drafts, scoped tabs, retry, idle answers and mobile', { timeout: 30000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-question-browser-'));
  const fakeServers = fixture.hosts.map((host) => new QuestionServer(host));
  let panel, browser;
  t.after(async () => {
    await browser?.close(); await stopPanel(panel);
    await Promise.all(fakeServers.map((server) => server.close()));
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all(fakeServers.map((server) => server.listen()));
  panel = await startPanel({ fixture, fakeServers, directory });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const host = fixture.hosts[0], server = fakeServers[0];
  const url = (target) => `${panel.url}/?${new URLSearchParams({ host: target.id, workspace: target.defaultCwd, thread: target.thread.id })}`;
  await page.goto(url(host));
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  server.ask({ id: 'normal-prose', type: 'agentMessage', text: 'Normal text with a question?' });
  await page.getByText('Normal text with a question?', { exact: true }).waitFor();
  assert.equal(await page.locator('.question-card').count(), 0);
  server.ask();
  const card = page.locator('.question-card');
  await card.waitFor();
  const option = card.getByRole('button', { name: 'Green', exact: true });
  await option.click();
  const typed = card.getByRole('textbox', { name: 'Any other detail? — typed answer', exact: true });
  await typed.fill('Keep it simple');
  await typed.evaluate((node) => { window.savedQuestionInput = node; node.focus(); });
  server.broadcast('item/agentMessage/delta', { threadId: host.thread.id, turnId: server.turn.id, itemId: 'normal-prose', delta: ' More work.' });
  await page.getByText('Normal text with a question? More work.', { exact: true }).waitFor();
  assert.equal(await typed.evaluate((node) => node === window.savedQuestionInput && document.activeElement === node), true);
  assert.equal(server.answerRequests.length, 0, 'choices are never automatically submitted');
  await page.goto(url(fixture.hosts[1]));
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  assert.equal(await card.count(), 0, 'questions do not leak across hosts');
  await page.goto(url(host));
  await card.waitFor();
  assert.equal(await option.getAttribute('aria-pressed'), 'true');
  assert.equal(await typed.inputValue(), 'Keep it simple');
  await page.locator('#prompt').fill('Keep my unsent draft');
  server.rejectAnswer = true;
  await card.getByRole('button', { name: 'Send answer' }).click();
  await card.getByText('Fixture send rejected', { exact: true }).waitFor();
  assert.equal(await option.getAttribute('aria-pressed'), 'true');
  await card.getByRole('button', { name: 'Send answer' }).click();
  await page.waitForFunction(() => !document.querySelector('.question-card'));
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep my unsent draft');
  const answer = server.answerRequests.at(-1);
  assert.equal(answer.method, 'turn/steer');
  assert.equal(answer.params.threadId, host.thread.id);
  assert.equal(answer.params.clientUserMessageId, `panel-question:${questions.item.id}`);
  assert.equal(answer.params.input[0].text, '> Which color?\n\nGreen\n\n> Any other detail?\n\nKeep it simple');
  assert.equal(fakeServers[1].answerRequests.length, 0);
  const fresh = await browser.newPage();
  await fresh.goto(url(host));
  await fresh.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  assert.equal(await fresh.locator('.question-card').count(), 0, 'the native clientId closes the form in another tab');

  server.ask({ ...questions.item, id: 'idle-question' });
  server.turn.status = 'completed';
  server.broadcast('turn/completed', { threadId: host.thread.id, turn: server.turn });
  await card.waitFor();
  await typed.fill('Custom mobile answer');
  await page.setViewportSize({ width: 390, height: 844 });
  await card.getByRole('textbox', { name: 'Which color? — typed answer', exact: true }).fill('Purple');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: '/tmp/codex-panel-question-mobile.png', animations: 'disabled' });
  await card.getByRole('button', { name: 'Send answer' }).click();
  await page.waitForFunction(() => !document.querySelector('.question-card'));
  assert.equal(server.answerRequests.at(-1).method, 'turn/start');
  assert.ok(server.answerRequests.at(-1).params.input[0].text.includes('Purple'));
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep my unsent draft');
});

test('acknowledged question reply stays after its question and closed across tabs/reload before native delivery', { timeout: 30000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panel-question-ack-'));
  const fakeServers = fixture.hosts.map((host) => new QuestionServer(host));
  let panel, browser;
  t.after(async () => {
    await browser?.close(); await stopPanel(panel);
    await Promise.all(fakeServers.map((server) => server.close()));
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all(fakeServers.map((server) => server.listen()));
  const server = fakeServers[0], host = fixture.hosts[0];
  // The Panel did not see the original event: exactly the late-attach case
  // captured on a remote host with Codex 0.162.1 (fixture acknowledgementOnlyReplay).
  server.ask();
  server.acceptOnly = true;
  panel = await startPanel({ fixture, fakeServers, directory });
  browser = await chromium.launch({ headless: true });
  const url = `${panel.url}/?${new URLSearchParams({ host: host.id, workspace: host.defaultCwd, thread: host.thread.id })}`;
  const page = await browser.newPage();
  const other = await browser.newPage();
  for (const tab of [page, other]) {
    tab.setDefaultTimeout(5000);
    await tab.goto(url);
    await tab.locator('.question-card').waitFor();
  }
  const card = page.locator('.question-card');
  await card.getByRole('button', { name: 'Green', exact: true }).click();
  await card.getByRole('textbox', { name: 'Any other detail? — typed answer', exact: true }).fill('Keep it simple');
  await card.getByRole('button', { name: 'Send answer' }).click();
  for (const tab of [page, other]) {
    await tab.waitForFunction(() => !document.querySelector('.question-card'));
    await tab.getByText('You · answer accepted; waiting for Codex', { exact: true }).waitFor();
    await tab.reload();
    await tab.waitForFunction(() => !document.querySelector('#renameThread').disabled);
    assert.equal(await tab.locator('.question-card').count(), 0);
    const messages = await tab.locator('.conversation .item').evaluateAll(nodes => nodes.map(node => node.textContent));
    const questionIndex = messages.findIndex(text => text.includes('Codex') && text.includes('Which color?'));
    const answerIndex = messages.findIndex(text => text.includes('Keep it simple'));
    assert.ok(questionIndex >= 0 && answerIndex > questionIndex, 'accepted answer stays after the question');
  }
  assert.equal(server.answerRequests.length, 1, 'reload and the other tab never resend');
  server.turn.items.push(server.pendingAnswer);
  for (const method of ['item/started', 'item/completed']) server.broadcast(method, {
    threadId: host.thread.id, turnId: server.turn.id, item: server.pendingAnswer,
  });
  for (const tab of [page, other]) {
    await tab.waitForFunction(() => !document.body.textContent.includes('You · answer accepted; waiting for Codex'));
    assert.equal(await tab.locator('.item-userMessage').filter({ hasText: 'Keep it simple' }).count(), 1);
  }
});
