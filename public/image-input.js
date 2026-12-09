import { panelFetch } from './ui-helpers.js';

let database;

function openDatabase() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('codex-panel-images', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('drafts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}

export async function imageDraft(key, images) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('drafts', images === undefined ? 'readonly' : 'readwrite');
    const store = transaction.objectStore('drafts');
    const request = images === undefined ? store.get(key)
      : images.length ? store.put(images, key) : store.delete(key);
    transaction.oncomplete = () => resolve(request.result || []);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Image storage cancelled'));
  });
}

export async function clearImageDraft(key, imageIds) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('drafts', 'readwrite');
    const store = transaction.objectStore('drafts');
    const request = store.get(key);
    request.onsuccess = () => {
      const remaining = (request.result || []).filter((image) => !imageIds.includes(image.id));
      if (remaining.length) store.put(remaining, key);
      else store.delete(key);
    };
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Image storage cancelled'));
  });
}

export async function prepareImages(files, existing) {
  if (existing.length + files.length > 20) throw new Error('Attach up to 20 images per prompt.');
  if (existing.reduce((sum, image) => sum + image.blob.size, 0) + files.reduce((sum, file) => sum + file.size, 0) > 500 * 1024 * 1024) {
    throw new Error('Images must total 500 MB or less.');
  }
  const images = [];
  for (const file of files) {
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
      throw new Error('Use PNG, JPEG, WebP or GIF images.');
    }
    if (!file.size) throw new Error('Each image must be nonempty.');
    const url = URL.createObjectURL(file);
    try {
      const preview = new Image();
      preview.src = url;
      await preview.decode();
      if (preview.naturalWidth * preview.naturalHeight > 40_000_000) throw new Error('Image exceeds 40 megapixels.');
      images.push({ id: crypto.randomUUID(), name: file.name || 'Pasted image', blob: file,
        width: preview.naturalWidth, height: preview.naturalHeight });
    } catch (error) {
      throw new Error(error.message === 'Image exceeds 40 megapixels.' ? error.message : `Cannot read image: ${file.name || 'pasted image'}`);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return [...existing, ...images];
}

export async function uploadImages(hostId, images, progress) {
  const host = `host=${encodeURIComponent(hostId)}`;
  const request = async (url, options) => {
    const response = await panelFetch(url, { ...options, signal: AbortSignal.timeout(60000) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Image upload failed');
    return result;
  };
  const upload = await request(`/api/uploads?${host}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: images.map(({ blob }) => ({ size: blob.size, type: blob.type })) }) });
  let offset = 0;
  const total = images.reduce((sum, { blob }) => sum + blob.size, 0);
  try {
    for (const { blob } of images) {
      for (let start = 0; start < blob.size; start += upload.chunkBytes) {
        const body = blob.slice(start, start + upload.chunkBytes);
        await request(`/api/uploads/${upload.id}?${host}&offset=${offset}`, { method: 'PUT', body });
        offset += body.size;
        progress(Math.round(offset / total * 100));
      }
    }
    return await request(`/api/uploads/${upload.id}/finish?${host}`, { method: 'POST' });
  } catch (error) {
    panelFetch(`/api/uploads/${upload.id}?${host}`, { method: 'DELETE', signal: AbortSignal.timeout(5000) }).catch(() => {});
    throw error;
  }
}
