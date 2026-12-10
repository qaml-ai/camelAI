// Loaded as raw source in the sandboxed chart document.
(() => {
  const root = document.getElementById('chart');
  const post = (message) => window.parent.postMessage(message, '*');
  let activeId;
  let current;
  let currentState;
  let observer;

  function isInlineRasterImage(uri) {
    if (typeof uri !== 'string') return false;
    const match = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,([a-z0-9+/]+)(={0,2})$/i.exec(uri);
    if (!match) return false;
    const [, data, padding] = match;
    return padding ? (data.length + padding.length) % 4 === 0 : data.length % 4 !== 1;
  }

  // Percent-decode to bytes (not decodeURIComponent, which rejects non-UTF-8 escapes).
  function percentDecode(text) {
    const encoder = new TextEncoder();
    const out = [];
    for (let i = 0; i < text.length;) {
      const hex = text.slice(i + 1, i + 3);
      if (text[i] === '%' && /^[0-9a-f]{2}$/i.test(hex)) {
        out.push(parseInt(hex, 16));
        i += 3;
      } else {
        const char = String.fromCodePoint(text.codePointAt(i));
        for (const byte of encoder.encode(char)) out.push(byte);
        i += char.length;
      }
    }
    return Uint8Array.from(out);
  }

  // A data: URL carries its bytes inline, so reading it makes no request. Decode it here, as
  // the Fetch data: URL processor does (the frame's CSP refuses even data: fetches).
  function readDataUri(uri, options) {
    const match = /^data:([^,]*),(.*)$/is.exec(uri.replace(/#.*$/s, ''));
    if (!match) throw new Error('Malformed data URL.');
    const [, meta, payload] = match;
    let bytes = percentDecode(payload);
    if (/;\s*base64\s*$/i.test(meta)) {
      let encoded = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        encoded += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      bytes = Uint8Array.from(atob(encoded.replace(/[\t\n\f\r ]+/g, '')), (char) => char.charCodeAt(0));
    }
    const response = options?.response;
    if (response === 'arrayBuffer') return bytes.buffer;
    if (response === 'blob') return new Blob([bytes]);
    const text = new TextDecoder().decode(bytes);
    return response === 'json' ? JSON.parse(text) : text;
  }

  // `state.blocked` records that this render refused linked data or an image, for the note.
  function offlineLoader(renderId, state) {
    async function block(uri, options) {
      // Vega asks for an image mark's URL even when the field is empty: nothing was linked.
      const linked = !(uri == null || (typeof uri === 'string' && uri.trim() === ''));
      if (linked && !state.blocked && options?.context !== 'href' && renderId === activeId) {
        state.blocked = true;
        post({ type: 'blocked', renderId });
      }
      // Vega uses error.url as a fallback image source. Leave it unset.
      throw new Error('Notebook charts only load inline resources.');
    }
    async function load(uri, options) {
      if (typeof uri === 'string' && /^data:/i.test(uri)) return readDataUri(uri, options);
      return block(uri, options);
    }
    return {
      options: {}, fileAccess: false, load, http: block, file: block,
      async sanitize(uri, options) {
        if (options?.context === 'image' && isInlineRasterImage(uri)) {
          return { href: uri };
        }
        return block(uri, options);
      },
    };
  }

  function tooltipText(value) {
    if (value === null || typeof value !== 'object') return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  // Match vega-tooltip's title, image and table order.
  function formatTooltip(value, valueToHtml) {
    if (Array.isArray(value)) {
      return '[' + value.map((item) => valueToHtml(tooltipText(item))).join(', ') + ']';
    }
    if (value === null || typeof value !== 'object') return valueToHtml(value);
    const { title, ...fields } = value;
    let content = title ? '<h2>' + valueToHtml(title) + '</h2>' : '';
    if (isInlineRasterImage(fields.image)) {
      content += `<img src="${valueToHtml(fields.image).replace(/"/g, '&quot;')}">`;
      delete fields.image;
    }
    const rows = Object.entries(fields)
      .filter(([, field]) => field !== undefined)
      .map(([key, field]) =>
        `<tr><td class="key">${valueToHtml(key)}</td><td class="value">${valueToHtml(tooltipText(field))}</td></tr>`
      );
    if (rows.length) content += '<table>' + rows.join('') + '</table>';
    return content || '{}';
  }

  function dimensions(element) {
    const rect = element.getBoundingClientRect();
    return { width: Math.max(1, Math.ceil(rect.width)), height: Math.max(1, Math.ceil(rect.height)) };
  }

  async function render({ renderId, spec, fill, theme, minHeight }) {
    activeId = renderId;
    // Match the page's color scheme, or the browser paints an opaque backdrop behind the frame.
    document.documentElement.style.colorScheme = theme === 'dark' ? 'dark' : 'light';
    observer?.disconnect();
    current?.finalize();
    current = undefined;
    // A pending embed may finish after its successor. Give each view its own mount.
    const mount = document.createElement('div');
    root.replaceChildren(mount);
    root.classList.toggle('fill', fill);
    const state = { blocked: false };
    try {
      const options = {
        actions: false, renderer: 'svg', loader: offlineLoader(renderId, state), tooltip: { formatTooltip },
      };
      let target = mount;
      if (!fill && spec.height === 'container' && Number.isFinite(minHeight) && minHeight > 0) {
        // Give Vega a definite plot height to measure; bound inputs go below it and stay visible.
        target = document.createElement('div');
        target.style.height = `${minHeight}px`;
        const bindings = document.createElement('div');
        mount.append(target, bindings);
        options.bind = bindings;
      }
      // vega-embed applies locales frame-wide, so a later chart must not inherit an earlier one's.
      window.vega.resetDefaultLocale?.();
      if (spec.usermeta && typeof spec.usermeta === 'object') {
        for (const key of ['formatLocale', 'timeFormatLocale']) {
          const locale = spec.usermeta.embedOptions?.[key];
          if (Object.prototype.toString.call(locale) === '[object Object]') options[key] = locale;
        }
        delete spec.usermeta.embedOptions;
      }
      const result = await window.vegaEmbed(target, spec, options);
      if (renderId !== activeId) {
        result.finalize();
        return;
      }
      current = result;
      currentState = state;
      for (const element of mount.querySelectorAll('div')) {
        Object.assign(element.style, { background: 'transparent', width: '100%', minWidth: '0' });
      }
      const svg = mount.querySelector('svg');
      if (!svg) throw new Error('Vega chart did not render an SVG.');
      Object.assign(svg.style, { background: 'transparent', display: 'block', maxWidth: '100%', height: 'auto', width: '100%' });

      let size = dimensions(mount);
      post({ type: 'rendered', renderId, ...size });
      observer = new ResizeObserver(() => {
        if (renderId !== activeId) return;
        const next = dimensions(mount);
        if (size.width === next.width && size.height === next.height) return;
        size = next;
        post({ type: 'size', renderId, ...size });
      });
      observer.observe(mount);
    } catch (error) {
      if (renderId !== activeId) return;
      current?.finalize();
      current = undefined;
      post({ type: 'error', renderId, message: String(error.message || error) });
    }
  }

  window.addEventListener('keydown', (event) => {
    if (event.isTrusted && event.key === 'Escape') post({ type: 'escape' });
  }, true);

  window.addEventListener('resize', () => {
    const result = current;
    if (!result) return;
    void result.view.resize().runAsync().catch((error) => {
      if (current === result) post({ type: 'error', renderId: activeId, message: String(error.message || error) });
    });
  });

  async function exportSvg(port) {
    try {
      const result = current;
      const state = currentState;
      if (!result) throw new Error('Chart is not ready.');
      const svg = await result.view.toSVG();
      if (current !== result) throw new Error('Chart changed during export.');
      // Report refusals on this port too: it is not ordered with window messages.
      port.postMessage({ svg, ...dimensions(root.querySelector('svg')), blocked: state.blocked });
    } catch (error) {
      port.postMessage({ error: String(error.message || error) });
    } finally {
      port.close();
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    if (event.data?.type === 'render') void render(event.data);
    if (event.data?.type === 'svg' && event.ports[0]) void exportSvg(event.ports[0]);
  });

  document.addEventListener('DOMContentLoaded', () => {
    post(window.vega && window.vegaLite && typeof window.vegaEmbed === 'function'
      ? { type: 'ready' }
      : { type: 'error', message: 'Failed to load the Vega chart libraries.' });
  }, { once: true });
})();
