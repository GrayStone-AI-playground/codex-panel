import assert from 'node:assert/strict';
import test from 'node:test';
import { splitDirectoryInput, matchingDirectories } from '../public/path-completion.js';

test('directory input separates parent and typed prefix without changing spaces or unicode', () => {
  assert.deepEqual(splitDirectoryInput('/'), { parent: '/', prefix: '' });
  assert.deepEqual(splitDirectoryInput('/home/sa'), { parent: '/home/', prefix: 'sa' });
  assert.deepEqual(splitDirectoryInput('/home/sample user/项目/'), { parent: '/home/sample user/项目/', prefix: '' });
  for (const value of ['', '~/', 'relative/path', '/bad\0name']) assert.equal(splitDirectoryInput(value), null);
});

test('suggestions contain directories only, filter prefixes and hide dot folders until requested', () => {
  const entries = ['home', 'Home Two', '.hidden', 'x', '../bad', '.', '..', 'bad\0name'].map(fileName => ({ fileName, isDirectory: true }));
  entries.push({ fileName: 'home.txt', isDirectory: false, isFile: true });
  assert.deepEqual(matchingDirectories(entries, 'ho'), ['home', 'Home Two']);
  assert.deepEqual(matchingDirectories(entries, '.'), ['.hidden']);
  assert.deepEqual(matchingDirectories(entries, 'z'), []);
});
