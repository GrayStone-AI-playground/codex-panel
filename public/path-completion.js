export function splitDirectoryInput(value) {
  if (!value.startsWith('/') || value.includes('\0')) return null;
  const slash = value.lastIndexOf('/');
  return { parent: value.slice(0, slash + 1), prefix: value.slice(slash + 1) };
}

export function matchingDirectories(entries, prefix) {
  return entries.filter(entry => entry.isDirectory && typeof entry.fileName === 'string'
    && entry.fileName && !['.', '..'].includes(entry.fileName) && !/[\/\0]/.test(entry.fileName)
    && (prefix.startsWith('.') || !entry.fileName.startsWith('.'))
    && entry.fileName.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase()))
    .map(entry => entry.fileName).sort((a, b) => a.localeCompare(b));
}

export class PathCompletion {
  constructor({ input, list, popup, status, getHost, readDirectory }) {
    Object.assign(this, { input, list, popup, status, getHost, readDirectory });
    this.cache = new Map();
    this.epoch = 0;
    this.items = [];
    this.active = -1;
    input.addEventListener('input', () => this.schedule());
    input.addEventListener('focus', () => this.schedule());
    input.addEventListener('keydown', event => this.keydown(event));
    input.parentElement.addEventListener('focusout', event => {
      if (!input.parentElement.contains(event.relatedTarget)) this.hide();
    });
    document.addEventListener('pointerdown', event => {
      if (!input.parentElement.contains(event.target)) this.hide();
    });
    window.addEventListener('resize', () => this.position());
    window.visualViewport?.addEventListener('resize', () => this.position());
    input.closest('dialog').addEventListener('scroll', () => this.position());
  }

  reset() {
    this.hide();
    this.cache.clear();
  }

  hide() {
    clearTimeout(this.timer);
    this.epoch++;
    this.items = [];
    this.active = -1;
    this.list.replaceChildren();
    this.list.hidden = true;
    if (this.popup.matches(':popover-open')) this.popup.hidePopover();
    this.popup.hidden = true;
    this.status.textContent = '';
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
  }

  schedule() {
    this.hide();
    const query = splitDirectoryInput(this.input.value);
    const host = this.getHost();
    if (!host || !query) return;
    const epoch = this.epoch;
    this.timer = setTimeout(() => this.load(host, query, epoch), 180);
  }

  async load(host, query, epoch) {
    const current = () => epoch === this.epoch && host === this.getHost();
    if (!current()) return;
    this.status.textContent = 'Loading folders…';
    this.popup.hidden = false;
    this.popup.showPopover();
    this.position();
    const key = `${host}\n${query.parent}`;
    let pending = this.cache.get(key);
    if (!pending) {
      pending = this.readDirectory(host, query.parent);
      this.cache.set(key, pending);
      while (this.cache.size > 8) this.cache.delete(this.cache.keys().next().value);
    }
    try {
      const result = await pending;
      if (!current()) return;
      const matches = matchingDirectories(result.entries || [], query.prefix);
      this.items = matches.slice(0, 50).map(name => query.parent + name + '/');
      this.list.replaceChildren(...this.items.map((path, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.id = `${this.list.id}-${index}`;
        button.setAttribute('role', 'option');
        button.setAttribute('aria-selected', 'false');
        button.tabIndex = -1;
        button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v11H3Z"/></svg>';
        const label = document.createElement('span');
        label.textContent = matches[index] + '/';
        button.append(label);
        button.title = path;
        button.addEventListener('mousedown', event => event.preventDefault());
        button.addEventListener('click', () => this.choose(index));
        return button;
      }));
      this.list.hidden = !this.items.length;
      this.input.setAttribute('aria-expanded', String(Boolean(this.items.length)));
      this.status.textContent = matches.length
        ? `${matches.length > 50 ? 'First 50 matches; type more to narrow. ' : ''}Folders in ${query.parent}`
        : `No matching folders in ${query.parent}`;
    } catch (error) {
      if (this.cache.get(key) === pending) this.cache.delete(key);
      if (current()) this.status.textContent = `Folder suggestions unavailable: ${error.message}. You can still type the full path.`;
    }
  }

  choose(index) {
    const path = this.items[index];
    if (!path || !this.getHost()) return;
    this.input.value = path;
    this.input.focus({ preventScroll: true });
    this.input.setSelectionRange(path.length, path.length);
    this.schedule();
  }

  position() {
    if (this.popup.hidden) return;
    const rect = this.input.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = (viewport?.offsetTop || 0) + 8;
    const bottom = (viewport?.offsetTop || 0) + (viewport?.height || innerHeight) - 8;
    const below = bottom - rect.bottom - 2;
    const above = rect.top - top - 2;
    const openAbove = below < 120 && above > below;
    Object.assign(this.popup.style, {
      left: `${rect.left}px`, width: `${rect.width}px`,
      top: openAbove ? 'auto' : `${rect.bottom + 2}px`,
      bottom: openAbove ? `${innerHeight - rect.top + 2}px` : 'auto',
      maxHeight: `${Math.max(60, Math.min(220, openAbove ? above : below))}px`,
    });
  }

  keydown(event) {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' && this.popup.hidden) {
      event.preventDefault();
      this.schedule();
      return;
    }
    if (event.key === 'Escape' && (this.items.length || this.status.textContent)) {
      event.preventDefault();
      event.stopPropagation();
      this.hide();
      return;
    }
    if (!this.items.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.active = (this.active + (event.key === 'ArrowDown' ? 1 : this.active < 0 ? 0 : -1) + this.items.length) % this.items.length;
      for (const [index, option] of [...this.list.children].entries()) option.setAttribute('aria-selected', String(index === this.active));
      const option = this.list.children[this.active];
      this.input.setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    } else if ((event.key === 'Enter' && this.active >= 0)
      || (event.key === 'Tab' && !event.shiftKey && (this.active >= 0 || this.items.length === 1))) {
      event.preventDefault();
      this.choose(this.active >= 0 ? this.active : 0);
    }
  }
}
