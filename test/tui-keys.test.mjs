import assert from 'node:assert/strict';
import test from 'node:test';
import { terminalKeySequences, withAlt } from '../public/tui-keys.js';

test('Alt uses terminal Meta sequences for editing keys', () => {
  assert.equal(withAlt(terminalKeySequences.backspace, 'backspace'), '\x1b\x7f');
  assert.equal(withAlt('d'), '\x1bd');
  assert.equal(withAlt(terminalKeySequences.left, 'left'), '\x1b[1;3D');
  assert.equal(withAlt(terminalKeySequences.right, 'right'), '\x1b[1;3C');
});
