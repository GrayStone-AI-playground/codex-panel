import { randomUUID } from 'node:crypto';
import path from 'node:path';

const IMAGE_TYPES = new Set(['imageView', 'imageGeneration']);
const LOCAL_IMAGE_LINK = /!?\[([^\]\n]*)\]\((?:<(\/[^>\n]+\.(?:avif|gif|jpe?g|png|webp))>|(\/[^)\n]+\.(?:avif|gif|jpe?g|png|webp)))\)/gi;

function imageName(item) {
  const filename = item.savedPath || item.path;
  return filename ? path.basename(filename) : 'Generated image';
}

export class ImageRegistry {
  constructor({ ttlMs = 24 * 60 * 60 * 1000, maxEntries = 5000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
  }

  decorate(hostId, value) {
    return this.walk(hostId, value);
  }

  get(id) {
    const entry = this.entries.get(id);
    if (!entry) return null;
    entry.touchedAt = this.now();
    return entry;
  }

  prune() {
    const expiry = this.now() - this.ttlMs;
    for (const [id, entry] of this.entries) {
      if (entry.touchedAt < expiry) this.entries.delete(id);
    }
  }

  walk(hostId, value) {
    if (Array.isArray(value)) return value.map((entry) => this.walk(hostId, entry));
    if (!value || typeof value !== 'object') return value;

    const copy = {};
    for (const [key, entry] of Object.entries(value)) copy[key] = this.walk(hostId, entry);
    if (value.type === 'agentMessage' && typeof value.text === 'string') {
      copy.text = this.decorateLocalImageLinks(hostId, value.text);
    }
    if (value.type === 'image' || value.type === 'localImage') {
      const source = value.type === 'image' && /^data:image\//i.test(value.url || '')
        ? { type: 'inline', data: value.url }
        : value.type === 'localImage' && value.path?.startsWith('/')
          ? { type: 'path', path: value.path } : null;
      if (source) {
        const name = value.path ? path.basename(value.path) : 'Attached image';
        const id = this.register(hostId, source, name, name);
        delete copy.url;
        delete copy.path;
        copy.panelImage = { id, name, alt: name };
      }
      return copy;
    }
    if (!IMAGE_TYPES.has(value.type)) return copy;

    const source = this.sourceFor(value);
    if (!source) return copy;
    const name = imageName(value);
    const alt = value.revisedPrompt || (value.type === 'imageView' ? `Image viewed by Codex: ${name}` : name);
    const id = this.register(hostId, source, name, alt);

    delete copy.path;
    delete copy.savedPath;
    delete copy.result;
    copy.panelImage = { id, name, alt };
    return copy;
  }

  decorateLocalImageLinks(hostId, text) {
    return text.replace(LOCAL_IMAGE_LINK, (_match, label, angledPath, plainPath) => {
      const imagePath = angledPath || plainPath;
      label ||= path.basename(imagePath);
      const id = this.register(hostId, { type: 'path', path: imagePath }, path.basename(imagePath), label);
      return `[${label}](/api/images/${id})`;
    });
  }

  register(hostId, source, name, alt) {
    const id = randomUUID();
    this.entries.set(id, {
      id,
      hostId,
      source,
      name,
      alt,
      touchedAt: this.now(),
    });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    return id;
  }

  sourceFor(item) {
    if (typeof item.savedPath === 'string' && item.savedPath.startsWith('/')) {
      return { type: 'path', path: item.savedPath };
    }
    if (typeof item.path === 'string' && item.path.startsWith('/')) {
      return { type: 'path', path: item.path };
    }
    if (typeof item.result === 'string' && item.result) {
      return { type: 'inline', data: item.result };
    }
    return null;
  }
}

export function decodeImageSource(value) {
  const source = String(value || '');
  const dataUrl = source.match(/^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i);
  const declaredType = dataUrl?.[1]?.toLowerCase() || null;
  const encoded = dataUrl?.[2] || source;
  const data = Buffer.from(encoded, 'base64');
  return { data, declaredType };
}

export function detectImageType(data) {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (data.length >= 12 && data.subarray(4, 12).toString('ascii').includes('ftypavif')) return 'image/avif';
  return null;
}
