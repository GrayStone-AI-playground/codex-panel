const PANEL_PAGES = new Set(['/', '/index.html', '/manage', '/manage/', '/tui', '/tui/']);

export function filePathFromHref(href, pageUrl) {
  let target = String(href || '').trim();
  if (!target || /^[#?]/.test(target) || target.startsWith('//')) return null;
  const explicitFile = /^file:\/\//i.test(target);
  if (explicitFile) {
    try {
      const url = new URL(target);
      target = (url.hostname && url.hostname !== 'localhost' ? `//${url.hostname}` : '') + url.pathname;
      target = target.replace(/^\/([a-z]:\/)/i, '$1');
    } catch { return null; }
  } else if (/^https?:/i.test(target)) {
    try {
      const url = new URL(target);
      if (url.origin !== new URL(pageUrl).origin) return null;
      target = url.pathname + url.hash;
    } catch { return null; }
  } else if (!/^[a-z]:[\\/]/i.test(target) && /^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return null;
  }
  const pathname = target.split(/[?#]/, 1)[0];
  if (!explicitFile && (PANEL_PAGES.has(pathname) || pathname.startsWith('/api/'))) return null;
  if (!/^(?:\/|~\/|\.{1,2}\/|[a-z]:[\\/]|\\\\)/i.test(target)
      && !/[/\\]|\.[a-z0-9]+(?:[:#]|$)/i.test(target)) return null;
  target = target.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
  try { return decodeURIComponent(target); } catch { return target; }
}

function escapeAttribute(value) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function fileLinkMarkup(path, label) {
  const escaped = escapeAttribute(path);
  return `<span class="file-reference"><button type="button" class="copy-file-path" data-file-path="${escaped}" aria-label="Copy path: ${escaped}" title="Copy path: ${escaped}">${label}</button></span>`;
}

let copyNoticeTimer;
function showCopyNotice(button, message) {
  let notice = document.querySelector('.file-copy-notice');
  if (!notice) {
    notice = document.createElement('div');
    notice.className = 'file-copy-notice';
    notice.setAttribute('role', 'status');
    document.body.append(notice);
  }
  clearTimeout(copyNoticeTimer);
  notice.textContent = message;
  notice.hidden = false;
  const rect = button.getBoundingClientRect();
  notice.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - notice.offsetWidth - 8))}px`;
  notice.style.top = `${Math.max(8, Math.min(rect.top - notice.offsetHeight - 6, innerHeight - notice.offsetHeight - 8))}px`;
  copyNoticeTimer = setTimeout(() => { notice.hidden = true; }, 1800);
}

async function copyPath(path) {
  try {
    await navigator.clipboard.writeText(path);
    return true;
  } catch {
    // Direct LAN HTTP may not expose the Clipboard API.
    const active = document.activeElement;
    const input = document.createElement('textarea');
    input.value = path;
    input.style.cssText = 'position:fixed;left:-10000px;top:0';
    document.body.append(input);
    input.select();
    try { return document.execCommand('copy'); }
    catch { return false; }
    finally { input.remove(); active?.focus({ preventScroll: true }); }
  }
}

export function bindFileCopies(body) {
  for (const button of body.querySelectorAll('button.copy-file-path[data-file-path]')) {
    button.addEventListener('click', async () => {
      const path = button.dataset.filePath;
      if (await copyPath(path)) {
        showCopyNotice(button, 'Path copied');
      } else {
        // Keep the exact path visible/selectable if clipboard permission fails.
        let fallback = button.parentElement.querySelector('.file-copy-fallback');
        if (!fallback) {
          fallback = document.createElement('code');
          fallback.className = 'file-copy-fallback';
          button.parentElement.append(fallback);
        }
        fallback.textContent = path;
        showCopyNotice(button, 'Could not copy. Select the path below.');
        const range = document.createRange();
        range.selectNodeContents(fallback);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
    });
  }
}
