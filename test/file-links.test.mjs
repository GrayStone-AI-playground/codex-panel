import assert from 'node:assert/strict';
import test from 'node:test';
import { filePathFromHref, fileLinkMarkup } from '../public/file-links.js';

const base = 'https://panel.example.test/?host=remote';
test('file references copy paths, not Panel URLs or editor line suffixes', () => {
  for (const [href, expected] of [
    ['/mnt/shared/projects/sample-part/cad/fixtures/test-print.stl', '/mnt/shared/projects/sample-part/cad/fixtures/test-print.stl'],
    ['/home/user/My%20Project/main.py:12:4', '/home/user/My Project/main.py'],
    ['https://panel.example.test/mnt/shape.stl', '/mnt/shape.stl'],
    ['/etc/config.toml#L7', '/etc/config.toml'],
    ['file:///home/user/diagram%20v2.svg', '/home/user/diagram v2.svg'],
    ['file:///C:/Projects/test.txt', 'C:/Projects/test.txt'],
    ['file:///api/config.txt', '/api/config.txt'], ['file:///manage', '/manage'],
    ['C:\\Projects\\part.stl', 'C:\\Projects\\part.stl'],
    ['~/part.stl', '~/part.stl'], ['./src/main.js:6', './src/main.js'],
    ['README.md', 'README.md'], ['src/app.js#L2-L5', 'src/app.js'],
    ['/tmp/100%done.stl', '/tmp/100%done.stl'],
  ]) assert.equal(filePathFromHref(href, base), expected, href);
});

test('real web links, Panel pages, anchors and registered image previews stay links', () => {
  for (const href of ['https://other.example/mnt/file.stl', '//other.example/guide', '#example', '?host=local',
    '/', '/manage', '/tui/', '/api/images/registered', 'mailto:user@example.test', 'javascript:alert(1)']) {
    assert.equal(filePathFromHref(href, base), null, href);
  }
  assert.ok(!fileLinkMarkup('/tmp/"<file>.txt', 'file').includes('data-file-path="/tmp/"'));
});
