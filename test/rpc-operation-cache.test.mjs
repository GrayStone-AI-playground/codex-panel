import assert from 'node:assert/strict';
import test from 'node:test';
import { RpcOperationCache } from '../lib/rpc-operation-cache.mjs';

test('reuses an in-flight or completed browser operation', async () => {
  const cache = new RpcOperationCache();
  let calls = 0;
  const request = {
    clientId: 'browser-1',
    operationId: 'send-1',
    signature: 'local:turn/start:same-input',
  };
  const action = async () => ({ call: ++calls });

  const [first, retried] = await Promise.all([cache.run(request, action), cache.run(request, action)]);
  assert.deepEqual(first, { call: 1 });
  assert.deepEqual(retried, { call: 1 });
  assert.equal(calls, 1);
});

test('rejects operation ids reused for different input', async () => {
  const cache = new RpcOperationCache();
  await cache.run({ clientId: 'browser-1', operationId: 'send-1', signature: 'first' }, async () => 'ok');
  assert.throws(
    () => cache.run({ clientId: 'browser-1', operationId: 'send-1', signature: 'second' }, async () => 'wrong'),
    /different parameters/,
  );
});
