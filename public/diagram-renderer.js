import mermaid from '/vendor/mermaid/mermaid.esm.min.mjs';

// Mermaid needs inline SVG styles for measurement. Keep those out of the chat
// document, whose stricter CSP stays unchanged. The result is an inert image.
mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'strict',
  suppressErrorRendering: true,
  maxTextSize: 50000,
  maxEdges: 500,
  layout: 'dagre',
  fontFamily: 'Arial, sans-serif',
  htmlLabels: false,
  secure: ['secure', 'securityLevel', 'startOnLoad', 'suppressErrorRendering', 'maxTextSize', 'maxEdges', 'htmlLabels', 'themeCSS'],
});

window.addEventListener('message', async (event) => {
  if (event.source !== parent || event.origin !== location.origin) return;
  const { id, source } = event.data || {};
  if (!/^panel-diagram-\d+$/.test(id) || typeof source !== 'string') return;
  try {
    if (source.length > 50000) throw new Error('Source exceeds the 50,000 character rendering limit.');
    const { svg } = await mermaid.render(id, source);
    const document = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const element = document.documentElement;
    const box = element.viewBox.baseVal;
    if (!(box.width > 0 && box.height > 0)) throw new Error('Diagram has no readable size.');
    const width = Math.ceil(box.width), height = Math.ceil(box.height);
    element.setAttribute('width', String(width));
    element.setAttribute('height', String(height));
    element.style.maxWidth = 'none';
    parent.postMessage({ id, svg: new XMLSerializer().serializeToString(element), width, height }, location.origin);
  } catch (error) {
    parent.postMessage({ id, error: String(error.message || error).slice(0, 500) }, location.origin);
  }
});
