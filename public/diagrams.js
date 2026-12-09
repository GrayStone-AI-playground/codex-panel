// Render only on request: large diagrams should not slow history loading or streaming.
let renderer;
let sequence = 0;
const pending = new Map();

function renderDiagram(source) {
  if (!renderer) {
    const frame = document.createElement('iframe');
    frame.className = 'diagram-renderer';
    frame.title = 'Diagram renderer';
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.src = '/diagram-renderer.html';
    const ready = new Promise((resolve, reject) => {
      frame.onload = resolve;
      frame.onerror = () => reject(new Error('Diagram renderer could not load.'));
    });
    renderer = { frame, ready };
    window.addEventListener('message', (event) => {
      if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
      const request = pending.get(event.data?.id);
      if (!request) return;
      if (event.data.error) request.reject(new Error(event.data.error));
      else if (typeof event.data.svg === 'string') request.resolve(event.data);
    });
    document.body.append(frame);
  }
  const id = `panel-diagram-${++sequence}`;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => pending.get(id)?.reject(new Error('Diagram rendering timed out. Reload the page to try again.')), 30000);
    const cleanup = () => { clearTimeout(timeout); pending.delete(id); };
    pending.set(id, {
      resolve: (value) => { cleanup(); resolve(value); },
      reject: (error) => { cleanup(); reject(error); },
    });
    renderer.ready.then(() => {
      if (pending.has(id)) renderer.frame.contentWindow.postMessage({ id, source }, location.origin);
    }).catch((error) => pending.get(id)?.reject(error));
  });
}

export function collectDiagrams(root) {
  return new Map([...root.querySelectorAll('.diagram')].map((element) => [element.dataset.diagramKey, {
    element, scrollLeft: element.querySelector('.diagram-viewport').scrollLeft,
  }]));
}

export function bindDiagrams(body, key, previous = new Map()) {
  for (const [index, code] of [...body.querySelectorAll('pre > code.language-mermaid')].entries()) {
    const source = code.textContent;
    const diagramKey = `${key}\n${index}`;
    const old = previous.get(diagramKey);
    if (old?.element.querySelector('code').textContent === source) {
      code.parentElement.replaceWith(old.element);
      requestAnimationFrame(() => { old.element.querySelector('.diagram-viewport').scrollLeft = old.scrollLeft; });
      continue;
    }
    const pre = code.parentElement;
    const block = document.createElement('section');
    block.className = 'diagram';
    block.dataset.diagramKey = diagramKey;
    const toolbar = document.createElement('div');
    toolbar.className = 'diagram-toolbar';
    toolbar.setAttribute('role', 'group');
    toolbar.setAttribute('aria-label', 'Diagram view');
    const label = document.createElement('span');
    label.textContent = 'Mermaid';
    const raw = document.createElement('button');
    raw.type = 'button'; raw.textContent = 'Raw';
    const rendered = document.createElement('button');
    rendered.type = 'button'; rendered.textContent = 'Rendered';
    toolbar.append(label, raw, rendered);
    const viewport = document.createElement('div');
    viewport.className = 'diagram-viewport';
    viewport.tabIndex = 0;
    viewport.setAttribute('role', 'region');
    viewport.setAttribute('aria-label', 'Rendered diagram — scroll to see more');
    const status = document.createElement('div');
    status.className = 'diagram-status';
    status.setAttribute('role', 'status');
    let mode = 'raw', loading = false;
    function show(next) {
      mode = next;
      raw.setAttribute('aria-pressed', String(mode === 'raw'));
      rendered.setAttribute('aria-pressed', String(mode === 'rendered'));
      pre.hidden = mode !== 'raw';
      viewport.hidden = mode !== 'rendered';
    }
    raw.onclick = () => show('raw');
    rendered.onclick = async () => {
      show('rendered');
      if (viewport.childElementCount || loading) return;
      loading = true;
      status.textContent = 'Rendering…';
      try {
        const { svg, width, height } = await renderDiagram(source);
        const image = document.createElement('img');
        image.alt = 'Mermaid diagram. Use Raw to read the source.';
        image.width = width; image.height = height;
        const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        image.onload = image.onerror = () => URL.revokeObjectURL(url);
        image.src = url;
        viewport.append(image);
        status.textContent = '';
      } catch (error) {
        show('raw');
        status.textContent = `Could not render diagram. ${error.message}`;
      } finally {
        loading = false;
      }
    };
    pre.replaceWith(block);
    block.append(toolbar, pre, viewport, status);
    show('raw');
  }
}
