import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldResizeTerminal } from '../public/tui-scroll.js';

test('defers a terminal resize while reading scrollback', () => {
  assert.equal(shouldResizeTerminal({ viewportY: 114, baseY: 120 }), false);
});

test('allows a terminal resize while following the prompt', () => {
  assert.equal(shouldResizeTerminal({ viewportY: 120, baseY: 120 }), true);
});
