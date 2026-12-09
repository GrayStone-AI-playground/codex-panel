import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { chromium } from 'playwright';
import { startPanel, stopPanel, unusedPort } from '../integration/helpers/panel-harness.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/questions-0.163.0.json', import.meta.url), 'utf8'));
const codexBinary = process.env.CODEX_QUESTION_TEST_BINARY || 'codex';
const { stdout: installed } = await promisify(execFile)(codexBinary, ['--version']);
assert.equal(installed.trim(), `codex-cli ${fixture.recordedAgainst.codexCliVersion}`,
  'Protocol experiment is version-pinned. Set CODEX_QUESTION_TEST_BINARY to the matching binary; review the fixture before testing another version.');
assert.equal(fixture.recordedAgainst.appServerVersion, fixture.recordedAgainst.codexCliVersion);
assert.equal(fixture.fixtureSchemaVersion, 1);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, description) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function completeResponse(response, item, sequence) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const emit = (type, fields) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  const id = `resp_fixture_${sequence}`;
  emit('response.created', { response: { id, status: 'in_progress', output: [] } });
  emit('response.output_item.added', { output_index: 0, item });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, status: 'completed', output: [item], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } });
  response.end();
}

async function startExperiment(t, mode) {
  const directory = await mkdtemp(path.join(tmpdir(), 'codex-panel-questions-'));
  const codexDirectory = path.join(directory, 'codex');
  const workspace = path.join(directory, 'workspace');
  await Promise.all([mkdir(codexDirectory), mkdir(workspace)]);
  const clients = [];
  const modelRequests = [];
  let child;
  let log = '';
  const tool = mode === 'async' ? fixture.asyncTool : fixture.questionTool;
  const model = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    if (request.method !== 'POST' || request.url !== '/v1/responses') {
      response.writeHead(404).end();
      return;
    }
    const body = JSON.parse(raw);
    const index = modelRequests.push({ body, response });
    // Only the first response is automatic. Later responses stay open so the
    // test can answer, reconnect or interrupt while the real turn is running.
    if (index === 1) completeResponse(response, {
      type: 'function_call', id: 'fc_fixture_question', call_id: 'call_fixture_question',
      name: tool.name, arguments: JSON.stringify(tool.arguments),
    }, index);
  });
  t.after(async () => {
    for (const client of clients) client.socket.terminate();
    for (const { response } of modelRequests) response.destroy();
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    await stopPanel({ child });
    await rm(directory, { recursive: true, force: true });
  });
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
  const port = await unusedPort();
  const url = `ws://127.0.0.1:${port}`;
  const args = ['app-server', '--listen', url];
  const config = [
    'model_provider="question_fixture"', `model="${fixture.model}"`,
    'model_providers.question_fixture.name="Local question fixture"',
    `model_providers.question_fixture.base_url="http://127.0.0.1:${model.address().port}/v1"`,
    'model_providers.question_fixture.wire_api="responses"',
    'model_providers.question_fixture.requires_openai_auth=false',
    'model_providers.question_fixture.supports_websockets=false',
    'check_for_update_on_startup=false', 'web_search="disabled"',
    'features.code_mode=false', 'features.default_mode_request_user_input=true',
    `features.send_message_to_user_async=${mode.startsWith('async')}`,
  ];
  for (const entry of config) args.push('-c', entry);
  // Deliberately do not inherit API keys, auth tokens or the user's CODEX_HOME.
  child = spawn(codexBinary, args, {
    cwd: workspace,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CODEX_HOME: codexDirectory },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (data) => { log += data; });
  child.stderr.on('data', (data) => { log += data; });
  await waitFor(() => {
    if (child.exitCode != null) throw new Error(log);
    return log.includes('listening on:');
  }, 'isolated App Server startup');

  async function connect() {
    const socket = new WebSocket(url);
    await once(socket, 'open');
    let nextId = 0;
    const events = [];
    const pending = new Map();
    const client = {
      socket, events,
      call(method, params) {
        const id = `fixture-client-${++nextId}`;
        return new Promise((resolve, reject) => {
          const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`RPC timed out: ${method}`)); }, 8000);
          pending.set(id, { resolve, reject, timeout });
          socket.send(JSON.stringify({ id, method, params }));
        });
      },
      answer(request, result) { socket.send(JSON.stringify({ id: request.id, result })); },
    };
    clients.push(client);
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      if (message.method) { events.push(message); return; }
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      clearTimeout(waiter.timeout);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    });
    socket.on('close', () => {
      for (const waiter of pending.values()) { clearTimeout(waiter.timeout); waiter.reject(new Error('Test client disconnected')); }
      pending.clear();
    });
    await client.call('initialize', { clientInfo: { name: 'panel_question_experiment', version: '1' }, capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: 'initialized' }));
    return client;
  }
  const first = await connect();
  const { thread } = await first.call('thread/start', {
    cwd: workspace, model: fixture.model, modelProvider: 'question_fixture', approvalPolicy: 'never', sandbox: 'read-only',
  });
  const { turn } = await first.call('turn/start', {
    threadId: thread.id, input: [{ type: 'text', text: 'Ask the synthetic question.' }],
    collaborationMode: { mode: mode === 'plan' ? 'plan' : 'default', settings: { model: fixture.model, reasoning_effort: 'low', developer_instructions: null } },
  });
  return {
    directory, workspace, first, thread, turn, connect, modelRequests, url,
    finishResponse(index) {
      completeResponse(modelRequests[index].response, {
        type: 'message', id: `msg_fixture_${index}`, role: 'assistant', phase: 'final_answer',
        content: [{ type: 'output_text', text: fixture.finalText, annotations: [] }],
      }, index + 1);
    },
  };
}

const questionIn = (client) => client.events.find((event) => event.method === 'item/tool/requestUserInput');
const resolvedIn = (client, request) => client.events.find((event) => event.method === 'serverRequest/resolved' && event.params.requestId === request.id);

test('empty answers dismiss a real native question without interrupting its turn', { timeout: 30000 }, async (t) => {
  const run = await startExperiment(t, 'plan');
  const request = await waitFor(() => questionIn(run.first), 'question');
  const second = await run.connect();
  await second.call('thread/resume', { threadId: run.thread.id, excludeTurns: true });
  await waitFor(() => questionIn(second), 'second client question');
  run.first.answer(request, { answers: {} });
  await waitFor(() => resolvedIn(run.first, request) && resolvedIn(second, request), 'dismissal resolution');
  await waitFor(() => run.modelRequests.length === 2, 'empty answers reach model');
  const output = run.modelRequests[1].body.input.find(item => item.type === 'function_call_output' && item.call_id === 'call_fixture_question');
  assert.deepEqual(JSON.parse(output.output), { answers: {} });
  assert.equal(run.first.events.some(event => event.method === 'turn/completed'), false, 'dismissal does not interrupt the turn');
  const late = await run.connect();
  await late.call('thread/resume', { threadId: run.thread.id, excludeTurns: true });
  await delay(100);
  assert.equal(questionIn(late), undefined, 'dismissed question is not replayed');
  run.finishResponse(1);
  await waitFor(() => run.first.events.some(event => event.method === 'turn/completed' && event.params.turn.status === 'completed'), 'normal turn completion');
});

test('browser: dismiss a native question across clients/reload without answering or interrupting', { timeout: 30000 }, async (t) => {
  let panel, browser;
  t.after(async () => { await browser?.close(); await stopPanel(panel); });
  const run = await startExperiment(t, 'default');
  const request = await waitFor(() => questionIn(run.first), 'native question');
  panel = await startPanel({
    fixture: { recordedAgainst: fixture.recordedAgainst, hosts: [{ id: 'question-fixture', label: 'Question fixture', defaultCwd: run.workspace }] },
    fakeServers: [{ url: run.url }], directory: run.directory,
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage(), other = await browser.newPage();
  const url = `${panel.url}/?${new URLSearchParams({ host: 'question-fixture', workspace: run.workspace, thread: run.thread.id })}`;
  for (const tab of [page, other]) {
    tab.setDefaultTimeout(5000);
    await tab.goto(url);
    await tab.locator('.question-card').waitFor();
  }
  await page.locator('#prompt').fill('Keep my draft');
  await page.locator('.question-card').getByRole('button', { name: 'Ignore', exact: true }).click();
  page.once('dialog', dialog => dialog.accept());
  await page.locator('.question-card').getByRole('button', { name: 'Dismiss', exact: true }).click();
  for (const tab of [page, other]) await tab.locator('.question-card').waitFor({ state: 'detached' });
  await waitFor(() => resolvedIn(run.first, request), 'daemon resolution');
  await waitFor(() => run.modelRequests.length === 2, 'no-answer tool output');
  const output = run.modelRequests[1].body.input.find(item => item.type === 'function_call_output' && item.call_id === 'call_fixture_question');
  assert.deepEqual(JSON.parse(output.output), { answers: {} });
  assert.equal(run.first.events.some(event => event.method === 'turn/completed'), false);
  await page.reload();
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  assert.equal(await page.locator('.question-card').count(), 0);
  assert.equal(await page.locator('#prompt').inputValue(), 'Keep my draft');
  run.finishResponse(1);
  await waitFor(() => run.first.events.some(event => event.method === 'turn/completed' && event.params.turn.status === 'completed'), 'normal turn completion');
});

for (const mode of ['plan', 'default']) {
  test(`${mode}: real daemon replays pending questions and accepts one cross-client answer`, { timeout: 30000 }, async (t) => {
    const run = await startExperiment(t, mode);
    const request = await waitFor(() => questionIn(run.first), 'initial question');
    assert.equal(request.params.isBlocking, mode === 'plan');
    assert.equal(request.params.autoResolutionMs, null);
    assert.ok(run.first.events.some((event) => event.params?.status?.activeFlags?.includes('waitingOnUserInput')));
    await delay(250);
    assert.equal(run.modelRequests.length, 1, 'isBlocking=false still waits for a user-input tool result in this release');

    const second = await run.connect();
    await second.call('thread/resume', { threadId: run.thread.id, excludeTurns: true });
    assert.equal((await waitFor(() => questionIn(second), 'late subscriber replay')).id, request.id);
    run.first.socket.terminate();
    second.socket.terminate();
    await delay(100);
    const third = await run.connect();
    await third.call('thread/resume', { threadId: run.thread.id, excludeTurns: true });
    const replay = await waitFor(() => questionIn(third), 'replay after all clients disconnected');
    assert.equal(replay.id, request.id);
    const fourth = await run.connect();
    await fourth.call('thread/resume', { threadId: run.thread.id, excludeTurns: true });
    await waitFor(() => questionIn(fourth), 'fourth client replay');
    third.answer(replay, fixture.answer);
    await waitFor(() => resolvedIn(third, replay) && resolvedIn(fourth, replay), 'cross-client resolution');
    await waitFor(() => run.modelRequests.length === 2, 'answer returned to model');
    const outputs = run.modelRequests[1].body.input.filter((item) => item.type === 'function_call_output');
    assert.ok(outputs.some((item) => item.call_id === 'call_fixture_question' && JSON.stringify(JSON.parse(item.output)) === JSON.stringify(fixture.answer)));
    fourth.answer(replay, { answers: { color: { answers: ['Green'] } } });
    run.finishResponse(1);
    await waitFor(() => third.events.some((event) => event.method === 'turn/completed'), 'turn completion');
    assert.equal(run.modelRequests.length, 2, 'stale duplicate answer must not create another model request');
    const late = await run.connect();
    await late.call('thread/resume', { threadId: run.thread.id, excludeTurns: true });
    await delay(100);
    assert.equal(questionIn(late), undefined, 'answered questions are not replayed');
  });
}

test('interrupt clears a real pending request without an answer', { timeout: 30000 }, async (t) => {
  const run = await startExperiment(t, 'plan');
  const request = await waitFor(() => questionIn(run.first), 'question');
  await run.first.call('turn/interrupt', { threadId: run.thread.id, turnId: run.turn.id });
  await waitFor(() => resolvedIn(run.first, request), 'cleared request');
  await waitFor(() => run.first.events.some((event) => event.method === 'turn/completed'), 'interrupted turn');
  const late = await run.connect();
  await late.call('thread/resume', { threadId: run.thread.id, excludeTurns: true });
  await delay(100);
  assert.equal(questionIn(late), undefined);
  assert.equal(run.modelRequests.length, 1, 'clearing is not an answer');
});

test('async attention message continues generation; answer travels as a steer', { timeout: 30000 }, async (t) => {
  const run = await startExperiment(t, 'async');
  const notification = await waitFor(() => run.first.events.find((event) => event.method === 'item/completed' && event.params.item?.delivery === 'async'), 'async agent message');
  assert.equal(notification.params.item.text, fixture.asyncTool.arguments.message);
  assert.equal(notification.params.item.questions, null);
  await waitFor(() => run.modelRequests.length === 2, 'generation continuing before an answer');
  assert.equal(questionIn(run.first), undefined);
  assert.equal(run.first.events.some((event) => event.params?.status?.activeFlags?.includes('waitingOnUserInput')), false);
  const result = await run.first.call('turn/steer', { threadId: run.thread.id, expectedTurnId: run.turn.id, input: [{ type: 'text', text: fixture.replyText }], clientUserMessageId: 'question-answer-fixture' });
  assert.equal(result.turnId, run.turn.id);
  run.finishResponse(1);
  await waitFor(() => run.modelRequests.length >= 3, 'steer arriving at model');
  assert.ok(JSON.stringify(run.modelRequests[2].body.input).includes('Blue'));
  run.finishResponse(2);
  await waitFor(() => run.first.events.some((event) => event.method === 'turn/completed'), 'async turn completion');
});

test('browser experiment: real pending question across reload and external answer', { timeout: 30000 }, async (t) => {
  let panel;
  let browser;
  // Node runs after hooks in registration order: close browser/Panel before
  // the daemon harness stops its process and removes the shared temp directory.
  t.after(async () => { await browser?.close(); await stopPanel(panel); });
  const run = await startExperiment(t, 'default');
  const request = await waitFor(() => questionIn(run.first), 'question');
  panel = await startPanel({
    fixture: { recordedAgainst: fixture.recordedAgainst, hosts: [{ id: 'question-fixture', label: 'Question fixture', defaultCwd: run.workspace }] },
    fakeServers: [{ url: run.url }], directory: run.directory,
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const query = new URLSearchParams({ host: 'question-fixture', workspace: run.workspace, thread: run.thread.id });
  await page.goto(`${panel.url}/?${query}`);
  await page.waitForSelector('.request-card');
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#renameThread')?.disabled === false);
  await page.waitForSelector('.request-card');
  assert.equal(await page.locator('.request-card').count(), 1, 'daemon replay restores the pending question after browser reload');
  run.first.answer(request, fixture.answer);
  await waitFor(() => resolvedIn(run.first, request), 'answer from another client');
  await waitFor(() => run.modelRequests.length === 2, 'model receives external answer');
  await delay(200);
  await page.waitForFunction(() => document.querySelectorAll('.request-card').length === 0);
  run.finishResponse(1);
});

test('browser: async reply steers the real daemon without touching the composer', { timeout: 30000 }, async (t) => {
  let panel, browser;
  t.after(async () => { await browser?.close(); await stopPanel(panel); });
  const run = await startExperiment(t, 'async');
  await waitFor(() => run.first.events.find((event) => event.method === 'item/completed' && event.params.item?.delivery === 'async'), 'async question');
  await waitFor(() => run.modelRequests.length === 2, 'generation continuing before the answer');
  panel = await startPanel({
    fixture: { recordedAgainst: fixture.recordedAgainst, hosts: [{ id: 'question-fixture', label: 'Question fixture', defaultCwd: run.workspace }] },
    fakeServers: [{ url: run.url }], directory: run.directory,
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto(`${panel.url}/?${new URLSearchParams({ host: 'question-fixture', workspace: run.workspace, thread: run.thread.id })}`);
  const card = page.locator('.question-card');
  await card.waitFor();
  await card.getByRole('textbox').fill('Green');
  assert.equal(run.modelRequests.length, 2, 'typing an answer must not submit it');
  await page.reload();
  await card.waitFor();
  assert.equal(await card.getByRole('textbox').inputValue(), 'Green');
  await page.locator('#prompt').fill('Unsent composer draft');
  await card.getByRole('button', { name: 'Send answer' }).click();
  await page.waitForFunction(() => !document.querySelector('.question-card'));
  assert.equal(await page.locator('#prompt').inputValue(), 'Unsent composer draft');
  run.finishResponse(1);
  await waitFor(() => run.modelRequests.length >= 3, 'answer arriving at model');
  assert.ok(JSON.stringify(run.modelRequests[2].body.input).includes('> Which color? I will continue while you answer.\\n\\nGreen'));
  run.finishResponse(2);
  await waitFor(() => run.first.events.some((event) => event.method === 'turn/completed'), 'async turn completion');
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#renameThread')?.disabled === false);
  assert.equal(await card.count(), 0, 'answered async question stays closed after reload');
  const secondPage = await browser.newPage();
  await secondPage.goto(page.url());
  await secondPage.waitForFunction(() => document.querySelector('#renameThread')?.disabled === false);
  assert.equal(await secondPage.locator('.question-card').count(), 0, 'native clientId identifies the answer in a fresh tab');
});

test('browser: native choices answer the real request and stay scoped to its session', { timeout: 30000 }, async (t) => {
  let panel, browser;
  t.after(async () => { await browser?.close(); await stopPanel(panel); });
  const run = await startExperiment(t, 'default');
  const request = await waitFor(() => questionIn(run.first), 'native question');
  const other = await run.first.call('thread/start', { cwd: run.workspace, model: fixture.model, modelProvider: 'question_fixture', approvalPolicy: 'never', sandbox: 'read-only' });
  await run.first.call('turn/start', { threadId: other.thread.id, input: [{ type: 'text', text: 'Seed the other test session.' }] });
  await waitFor(() => run.modelRequests.length === 2, 'other session model request');
  run.finishResponse(1);
  await waitFor(() => run.first.events.some((event) => event.method === 'turn/completed' && event.params.threadId === other.thread.id), 'other session saved');
  panel = await startPanel({
    fixture: { recordedAgainst: fixture.recordedAgainst, hosts: [{ id: 'question-fixture', label: 'Question fixture', defaultCwd: run.workspace }] },
    fakeServers: [{ url: run.url }], directory: run.directory,
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const url = (threadId) => `${panel.url}/?${new URLSearchParams({ host: 'question-fixture', workspace: run.workspace, thread: threadId })}`;
  page.setDefaultTimeout(5000);
  await page.goto(url(run.thread.id));
  const card = page.locator('.question-card');
  await card.getByRole('button', { name: 'Green Green option', exact: true }).click();
  await page.goto(url(other.thread.id));
  await page.waitForFunction(() => !document.querySelector('#renameThread').disabled);
  assert.equal(await card.count(), 0, 'a pending native question belongs only to its session');
  await page.goto(url(run.thread.id));
  await card.waitFor();
  assert.equal(await card.getByRole('button', { name: 'Green Green option', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.getByText('Waiting for your answer', { exact: true }).waitFor();
  await page.locator('#prompt').fill('Unsent native-question draft');
  await card.getByRole('button', { name: 'Send answer' }).click();
  await page.waitForFunction(() => !document.querySelector('.question-card'));
  await waitFor(() => resolvedIn(run.first, request), 'native request resolution');
  await waitFor(() => run.modelRequests.length === 3, 'native answer reaches model');
  const output = run.modelRequests[2].body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_fixture_question');
  assert.deepEqual(JSON.parse(output.output), { answers: { color: { answers: ['Green'] } } });
  assert.equal(await page.locator('#prompt').inputValue(), 'Unsent native-question draft');
  run.finishResponse(2);
});
