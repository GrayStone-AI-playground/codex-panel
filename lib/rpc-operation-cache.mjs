export class RpcOperationCache {
  constructor({ ttlMs = 15 * 60 * 1000, maxEntries = 1000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.operations = new Map();
  }

  run({ clientId, operationId, signature }, action) {
    if (!operationId) return action();
    if (typeof clientId !== 'string' || clientId.length > 128
      || typeof operationId !== 'string' || operationId.length > 160) {
      throw new Error('Invalid browser operation id');
    }

    const key = `${clientId}:${operationId}`;
    const existing = this.operations.get(key);
    if (existing) {
      if (existing.signature !== signature) throw new Error('Browser operation id was reused with different parameters');
      existing.touchedAt = Date.now();
      return existing.promise;
    }

    const operation = {
      signature,
      touchedAt: Date.now(),
      promise: Promise.resolve().then(action),
    };
    this.operations.set(key, operation);
    if (this.operations.size > this.maxEntries) this.operations.delete(this.operations.keys().next().value);
    return operation.promise;
  }

  prune(now = Date.now()) {
    const expiry = now - this.ttlMs;
    for (const [key, operation] of this.operations) {
      if (operation.touchedAt < expiry) this.operations.delete(key);
    }
  }
}
