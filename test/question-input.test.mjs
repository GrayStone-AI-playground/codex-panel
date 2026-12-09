import assert from 'node:assert/strict';
import test from 'node:test';
import { asyncQuestions, questionClientId, questionReply } from '../public/question-input.js';
import { AppServerClient } from '../lib/app-server-client.mjs';

test('async question metadata supplies choices; ordinary prose is not parsed as a form', () => {
  const item = { id: 'q1', type: 'agentMessage', text: 'Which color?', delivery: 'async',
    questions: [{ title: 'Which color?', options: ['Blue', 'Green'] }, { title: 'Any notes?', options: null }] };
  const questions = asyncQuestions(item);
  assert.deepEqual(questions[0].options, [{ label: 'Blue' }, { label: 'Green' }]);
  assert.deepEqual(questions[1].options, []);
  assert.equal(questionClientId(item), 'panel-question:q1');
  assert.equal(questionReply(questions, { 0: { answers: ['Green'] }, 1: { answers: ['No notes'] } }), '> Which color?\n\nGreen\n\n> Any notes?\n\nNo notes');
  assert.deepEqual(asyncQuestions({ type: 'agentMessage', text: 'Which color? Blue or Green?' }), []);
  assert.deepEqual(asyncQuestions({ ...item, questions: null }), [{ id: '0', question: 'Which color?', options: [] }]);
});

test('pending native requests retain their payload for replay and clear on external resolution', () => {
  const client = new AppServerClient({ id: 'test' });
  const request = { id: 7, method: 'item/tool/requestUserInput', params: { threadId: 'thread', questions: [] } };
  client.handleMessage(JSON.stringify(request));
  assert.deepEqual(client.serverRequests.get(7), request);
  assert.throws(() => client.respondToServerRequest(7, {}), /not connected/);
  assert.equal(client.serverRequests.has(7), true, 'a failed local send leaves the request pending');
  client.handleMessage(JSON.stringify({ method: 'serverRequest/resolved', params: { requestId: 7 } }));
  assert.equal(client.serverRequests.size, 0);
  assert.throws(() => client.respondToServerRequest(7, {}), /no longer pending/);
});
