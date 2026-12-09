import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeImageSource, detectImageType, ImageRegistry } from '../lib/image-registry.mjs';

test('replaces a local image path with an opaque browser reference', () => {
  const registry = new ImageRegistry();
  const result = registry.decorate('remote', { item: { type: 'imageView', id: 'i1', path: '/tmp/private.png' } });
  assert.equal(result.item.path, undefined);
  assert.equal(result.item.panelImage.name, 'private.png');
  assert.equal(registry.get(result.item.panelImage.id).source.path, '/tmp/private.png');
});

test('keeps generated image bytes out of the decorated browser payload', () => {
  const registry = new ImageRegistry();
  const result = registry.decorate('local', {
    type: 'imageGeneration',
    result: 'iVBORw0KGgo=',
    revisedPrompt: 'green square',
  });
  assert.equal(result.result, undefined);
  assert.equal(result.panelImage.alt, 'green square');
});

test('keeps user image bytes out of history payloads and ties lazy loading to its host', () => {
  const registry = new ImageRegistry();
  const url = 'data:image/png;base64,iVBORw0KGgo=';
  const item = registry.decorate('remote', { type: 'userMessage', content: [{ type: 'image', url }] });
  assert.equal(item.content[0].url, undefined);
  const entry = registry.get(item.content[0].panelImage.id);
  assert.equal(entry.hostId, 'remote');
  assert.equal(entry.source.data, url);
});

test('turns an agent local-image link into an opaque Panel image link', () => {
  const registry = new ImageRegistry();
  const result = registry.decorate('local', {
    type: 'agentMessage',
    text: 'Open [render.png](/home/user/output/render.png), but keep [notes](/home/user/notes.md).',
  });
  const match = result.text.match(/\[render\.png\]\(\/api\/images\/([^)]+)\)/);
  assert.ok(match);
  assert.match(result.text, /\[notes\]\(\/home\/user\/notes\.md\)/);
  assert.equal(registry.get(match[1]).source.path, '/home/user/output/render.png');
});

test('decodes data URLs and identifies supported image bytes', () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const decoded = decodeImageSource(`data:image/png;base64,${png.toString('base64')}`);
  assert.equal(decoded.declaredType, 'image/png');
  assert.equal(detectImageType(decoded.data), 'image/png');
});

test('normal Markdown images become lazy links, including empty alt and angle-wrapped paths', () => {
  const registry = new ImageRegistry();
  for (const [markdown, expected] of [
    ['![Photo](/home/me/photo.jpg)', '/home/me/photo.jpg'],
    ['![](/home/me/photo.png)', '/home/me/photo.png'],
    ['![Photo](</home/me/my photo (1).png>)', '/home/me/my photo (1).png'],
  ]) {
    const result = registry.decorate('remote', { type: 'agentMessage', text: markdown });
    assert.ok(!result.text.startsWith('!'));
    const match = result.text.match(/\]\(\/api\/images\/([^)]+)\)/);
    assert.ok(match, result.text);
    assert.equal(registry.get(match[1]).source.path, expected);
    assert.equal(registry.get(match[1]).hostId, 'remote');
  }
  const external = '![External](https://example.com/photo.png)';
  assert.equal(registry.decorate('remote', { type: 'agentMessage', text: external }).text, external);
});
