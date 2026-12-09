export class ThreadSubscriptions {
  constructor({
    idleMs = 5 * 60 * 1000,
    maxPerHost = 20,
    now = () => Date.now(),
    unsubscribe,
  } = {}) {
    this.idleMs = idleMs;
    this.maxPerHost = maxPerHost;
    this.now = now;
    this.unsubscribe = unsubscribe;
    this.byHost = new Map();
    this.views = new Map();
    this.hostLocks = new Map();
  }

  view(viewer, hostId, threadId) {
    if (!hostId || !threadId) {
      this.views.delete(viewer);
      return;
    }
    this.views.set(viewer, { hostId, threadId });
    if (this.byHost.get(hostId)?.has(threadId)) this.touch(hostId, threadId);
  }

  release(viewer) {
    this.views.delete(viewer);
  }

  touch(hostId, threadId, { active = false } = {}) {
    if (!hostId || !threadId) return;
    const subscriptions = this.hostSubscriptions(hostId);
    const current = subscriptions.get(threadId);
    subscriptions.set(threadId, {
      lastUsedAt: this.now(),
      active: active || Boolean(current?.active),
    });
  }

  setActive(hostId, threadId, active) {
    if (!hostId || !threadId) return;
    this.touch(hostId, threadId, { active });
    this.byHost.get(hostId).get(threadId).active = active;
  }

  remove(hostId, threadId) {
    this.byHost.get(hostId)?.delete(threadId);
  }

  removeHost(hostId) {
    this.byHost.delete(hostId);
    this.hostLocks.delete(hostId);
    for (const [viewer, view] of this.views) {
      if (view.hostId === hostId) this.views.delete(viewer);
    }
  }

  async reserve(hostId, threadId) {
    return this.withHostLock(hostId, () => this.reserveLocked(hostId, threadId));
  }

  async reserveLocked(hostId, threadId) {
    const subscriptions = this.hostSubscriptions(hostId);
    if (subscriptions.has(threadId)) {
      this.touch(hostId, threadId);
      return;
    }
    while (subscriptions.size >= this.maxPerHost) {
      const candidate = this.oldestIdle(hostId);
      if (!candidate) {
        const error = new Error(`Host ${hostId} has ${this.maxPerHost} active or viewed sessions`);
        error.code = 'SUBSCRIPTION_LIMIT';
        throw error;
      }
      await this.unsubscribe(hostId, candidate);
      subscriptions.delete(candidate);
    }
    this.touch(hostId, threadId);
  }

  async prune() {
    const expiry = this.now() - this.idleMs;
    for (const hostId of this.byHost.keys()) {
      await this.withHostLock(hostId, () => this.pruneHost(hostId, expiry));
    }
  }

  async pruneHost(hostId, expiry) {
    const subscriptions = this.byHost.get(hostId);
    if (!subscriptions) return;
    for (const [threadId, subscription] of subscriptions) {
      if (subscription.active || subscription.lastUsedAt > expiry || this.isViewed(hostId, threadId)) continue;
      await this.unsubscribe(hostId, threadId);
      subscriptions.delete(threadId);
    }
  }

  async withHostLock(hostId, action) {
    const previous = this.hostLocks.get(hostId) || Promise.resolve();
    const current = previous.catch(() => {}).then(action);
    this.hostLocks.set(hostId, current);
    try {
      return await current;
    } finally {
      if (this.hostLocks.get(hostId) === current) this.hostLocks.delete(hostId);
    }
  }

  isViewed(hostId, threadId) {
    for (const view of this.views.values()) {
      if (view.hostId === hostId && view.threadId === threadId) return true;
    }
    return false;
  }

  oldestIdle(hostId) {
    let oldest = null;
    let oldestAt = Infinity;
    for (const [threadId, subscription] of this.hostSubscriptions(hostId)) {
      if (subscription.active || this.isViewed(hostId, threadId)) continue;
      if (subscription.lastUsedAt < oldestAt) {
        oldest = threadId;
        oldestAt = subscription.lastUsedAt;
      }
    }
    return oldest;
  }

  hostSubscriptions(hostId) {
    if (!this.byHost.has(hostId)) this.byHost.set(hostId, new Map());
    return this.byHost.get(hostId);
  }
}
