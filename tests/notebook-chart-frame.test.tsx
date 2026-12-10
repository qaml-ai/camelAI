import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildChartFrameDocument } from '@/components/chat-file-preview/notebook-preview/chart-frame';
import { VegaLiteChart } from '@/components/chat-file-preview/notebook-preview/vega-lite-chart';

const inlineSpec = {
  mark: 'bar',
  datasets: { counts: [{ category: 'A', count: 1 }] },
  data: { name: 'counts' },
};
const note = "This chart's linked data or images aren't shown. Previews only load what's saved in the notebook.";
const png = 'data:image/png;base64,iVBORw0KGgo=';
const blockedUrls = [
  'https://example.com/data.json', 'image.png', '/data', '//example.com/image',
  'data:application/json,[]', 'data:image/svg+xml;base64,PHN2Zy8+',
];

type Load = (uri: unknown, options?: { context?: string; response?: string }) => Promise<unknown>;
interface EmbedOptions {
  loader: { load: Load; http: Load; file: Load; sanitize: Load };
  tooltip: { formatTooltip: (value: unknown, escape: (value: unknown) => string) => string };
}

function startRuntime() {
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  const win = frame.contentWindow as Window & typeof globalThis;
  const parent = { postMessage: vi.fn() };
  const makeResult = () => ({
    view: { toSVG: vi.fn(async () => '<svg/>') },
    finalize: vi.fn(),
  });
  const embed = vi.fn(async (mount: HTMLElement, _spec: unknown, _options: EmbedOptions) => {
    mount.appendChild(win.document.createElementNS('http://www.w3.org/2000/svg', 'svg'));
    return makeResult();
  });
  let observeSize = () => {};
  Object.defineProperty(win, 'parent', { value: parent });
  Object.assign(win, {
    vega: {}, vegaLite: {}, vegaEmbed: embed,
    ResizeObserver: class {
      constructor(callback: () => void) { observeSize = callback; }
      observe() {}
      disconnect() {}
    },
  });
  const doc = new DOMParser().parseFromString(buildChartFrameDocument(), 'text/html');
  win.document.body.appendChild(doc.getElementById('chart')!);
  const listeners = vi.spyOn(win as Window, 'addEventListener');
  win.eval(doc.querySelector('script[nonce]')!.textContent!);
  const loaded = () => win.document.dispatchEvent(new win.Event('DOMContentLoaded'));
  function send(data: unknown, source: unknown = parent, ports: unknown[] = []) {
    win.dispatchEvent(new win.MessageEvent('message', {
      data, source: source as Window, ports: ports as MessagePort[],
    }));
  }
  async function renderSpec(renderId = 1, spec: object = inlineSpec, sizing: { minHeight?: number; fill?: boolean } = {}) {
    send({ type: 'render', renderId, spec: structuredClone(spec), fill: false, ...sizing });
    await waitFor(() => expect(parent.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'rendered', renderId }), '*'));
    return embed.mock.lastCall!;
  }
  return { win, parent, embed, send, renderSpec, loaded, listeners, makeResult, observeSize: () => observeSize() };
}

afterEach(() => {
  document.querySelectorAll('body > iframe').forEach(frame => frame.remove());
  document.documentElement.classList.remove('dark');
});

describe('sandboxed Vega runtime', () => {
  it('reports library readiness once and reports a missing library', () => {
    const good = startRuntime();
    good.loaded();
    good.loaded();
    expect(good.parent.postMessage.mock.calls).toEqual([[{ type: 'ready' }, '*']]);

    const bad = startRuntime();
    Object.assign(bad.win, { vegaEmbed: undefined });
    bad.loaded();
    expect(bad.parent.postMessage).toHaveBeenCalledWith({ type: 'error', message: expect.any(String) }, '*');
  });

  it('forwards only trusted Escape keydowns from the frame', () => {
    const { win, parent, listeners } = startRuntime();
    win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(parent.postMessage).not.toHaveBeenCalled();

    // jsdom dispatches only untrusted keyboard events. Exercise the native-input branch directly.
    const handleKey = listeners.mock.calls.find(([type]) => type === 'keydown')![1] as EventListener;
    handleKey({ key: 'Enter', isTrusted: true } as KeyboardEvent);
    expect(parent.postMessage).not.toHaveBeenCalled();
    handleKey({ key: 'Escape', isTrusted: true } as KeyboardEvent);
    expect(parent.postMessage.mock.calls).toEqual([[{ type: 'escape' }, '*']]);
  });

  it('accepts only its parent and renders inline data with host embed options', async () => {
    const { send, renderSpec, embed } = startRuntime();
    send({ type: 'render', renderId: 9, spec: inlineSpec }, window);
    expect(embed).not.toHaveBeenCalled();
    const formatLocale = { decimal: ',', thousands: '.', grouping: [3], currency: ['', ' €'] };
    const timeFormatLocale = { periods: ['vorm.', 'nachm.'] };
    const [mount, spec, options] = await renderSpec(1, {
      ...inlineSpec, usermeta: { author: 'A', embedOptions: {
        formatLocale, timeFormatLocale, actions: true, defaultStyle: true, loader: { baseURL: '/files/' },
      } },
    });
    expect(spec).toEqual({ ...inlineSpec, usermeta: { author: 'A' } });
    expect(options).toMatchObject({ formatLocale, timeFormatLocale, actions: false, renderer: 'svg',
      loader: { fileAccess: false, options: {} } });
    expect(options.loader).not.toHaveProperty('baseURL');
    expect(options).not.toHaveProperty('defaultStyle');
    expect(mount.querySelector('svg')!.style.width).toBe('100%');
    expect(mount.querySelector('svg')!.style.display).toBe('block');
  });

  it('accepts each locale independently and only as a plain object', async () => {
    const { renderSpec } = startRuntime();
    const [, , first] = await renderSpec(1, { usermeta: { embedOptions: { formatLocale: [], timeFormatLocale: {} } } });
    expect(first).not.toHaveProperty('formatLocale');
    expect(first).toHaveProperty('timeFormatLocale', {});
    const [, , second] = await renderSpec(2, { usermeta: { embedOptions: { formatLocale: {}, timeFormatLocale: new Date() } } });
    expect(second).toHaveProperty('formatLocale', {});
    expect(second).not.toHaveProperty('timeFormatLocale');
  });

  it('gives only inline container-height charts a definite plot height, with bound inputs below it', async () => {
    const { renderSpec } = startRuntime();
    const [plot, , containerOptions] = await renderSpec(1, { height: 'container' }, { minHeight: 380 });
    expect(plot.style.height).toBe('380px');
    expect((containerOptions as { bind?: unknown }).bind).toBe(plot.nextElementSibling);
    expect(plot.parentElement!.parentElement!.id).toBe('chart');
    const [content, , contentOptions] = await renderSpec(2, { height: 160 }, { minHeight: 320 });
    expect(content.style.height).toBe('');
    expect(contentOptions).not.toHaveProperty('bind');
    const [fill, , fillOptions] = await renderSpec(3, { height: 'container' }, { fill: true, minHeight: 320 });
    expect(fill.style.height).toBe('');
    expect(fillOptions).not.toHaveProperty('bind');
    expect(fill.parentElement!.classList.contains('fill')).toBe(true);
  });

  it('resets the frame-wide locale before every chart', async () => {
    const { win, renderSpec } = startRuntime();
    const resetDefaultLocale = vi.fn();
    Object.assign((win as unknown as { vega: object }).vega, { resetDefaultLocale });
    await renderSpec(1, { usermeta: { embedOptions: { formatLocale: { decimal: ',' } } } });
    await renderSpec(2, inlineSpec);
    expect(resetDefaultLocale).toHaveBeenCalledTimes(2);
  });

  it('reads data: URLs saved in the spec for data loads, without a network request or a note', async () => {
    const { renderSpec, parent, win } = startRuntime();
    const [, , { loader }] = await renderSpec();
    await expect(loader.load('data:text/csv,category%2Cvalue%0AA%2C4', { context: 'dataflow' }))
      .resolves.toBe('category,value\nA,4');
    await expect(loader.load('data:application/json;base64,' + btoa('[{"a":1}]'), { context: 'dataflow' }))
      .resolves.toBe('[{"a":1}]');
    await expect(loader.load('data:application/json,%5B1%5D', { context: 'dataflow', response: 'json' }))
      .resolves.toEqual([1]);
    await expect(loader.load('data:text/plain;charset=utf-8,caf%C3%A9 %F0%9F%90%AA', {})).resolves.toBe('café 🐪');
    const buffer = await loader.load('data:application/octet-stream;base64,AAEC', { response: 'arrayBuffer' });
    expect(Array.from(new Uint8Array(buffer as ArrayBuffer))).toEqual([0, 1, 2]);
    // As Fetch reads them: the fragment is dropped and the body percent-decoded before base64.
    await expect(loader.load('data:application/json;base64,WzQyXQ%3D%3D', {})).resolves.toBe('[42]');
    await expect(loader.load('data:application/json,%5B42%5D#rows', {})).resolves.toBe('[42]');
    await expect(loader.load('data:application/json; base64 ,WzQy XQ==', {})).resolves.toBe('[42]');
    await expect(loader.load('data:text/plain;base64,@@@', {})).rejects.toThrow();
    await expect(loader.load('data:no-comma', {})).rejects.toThrow();
    expect(parent.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'blocked' }), '*');
    // Only data loads read them: the raw http/file paths and image sanitizing are unchanged.
    await expect(loader.http('data:text/plain,x')).rejects.toBeInstanceOf(win.Error);
    await expect(loader.sanitize('data:text/plain,x', { context: 'image' })).rejects.toBeInstanceOf(win.Error);
  });

  it("follows the page's color scheme so the frame stays transparent", async () => {
    const { win, send, parent } = startRuntime();
    send({ type: 'render', renderId: 1, spec: inlineSpec, fill: false, theme: 'dark' });
    await waitFor(() => expect(parent.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'rendered', renderId: 1 }), '*'));
    expect(win.document.documentElement.style.colorScheme).toBe('dark');
    send({ type: 'render', renderId: 2, spec: inlineSpec, fill: false, theme: 'light' });
    expect(win.document.documentElement.style.colorScheme).toBe('light');
  });

  it.each(['load', 'http', 'file', 'sanitize'] as const)('blocks %s requests without returning a fallback URL', async (method) => {
    const { renderSpec, parent, win } = startRuntime();
    const [, , { loader }] = await renderSpec();

    async function expectBlocked(request: Promise<unknown>) {
      await expect(request).rejects.toBeInstanceOf(win.Error);
      await expect(request).rejects.not.toHaveProperty('url');
    }
    await expectBlocked(loader.sanitize(png, { context: 'href' }));
    expect(parent.postMessage).not.toHaveBeenCalledWith({ type: 'blocked', renderId: 1 }, '*');

    for (const uri of [...blockedUrls, 'file:///image.png', 'blob:example', 'data:image/png,abcd',
      'data:image/png;base64,', 'data:image/png;base64,A', 'data:image/png;base64,AA=',
      'data:image/png;base64,AA=A', png + '#fragment', png + '\n', 123, null, { href: png }]) {
      // A data: URL is inline data, which a data load reads (see below).
      if (method === 'load' && typeof uri === 'string' && uri.startsWith('data:')) continue;
      await expectBlocked(loader[method](uri, { context: method === 'sanitize' ? 'image' : 'dataflow' }));
    }
    expect(parent.postMessage).toHaveBeenCalledWith({ type: 'blocked', renderId: 1 }, '*');
    if (method !== 'load') await expectBlocked(loader[method](png));
    if (method !== 'sanitize' && method !== 'load') await expectBlocked(loader[method](png, { context: 'image' }));
    for (const format of ['png', 'JPEG', 'jpg', 'gif', 'webp']) {
      const uri = png.replace('png', format);
      await expect(loader.sanitize(uri, { context: 'image' })).resolves.toEqual({ href: uri });
    }
  });

  it('places inline raster images between the tooltip title and table and escapes other image fields as text', async () => {
    const [, , { tooltip: { formatTooltip } }] = await startRuntime().renderSpec();
    const escape = (value: unknown) => String(value).replace(/</g, '&lt;');
    expect(formatTooltip({ title: 'Title', image: png, count: 4 }, escape))
      .toBe(`<h2>Title</h2><img src="${png}"><table><tr><td class="key">count</td><td class="value">4</td></tr></table>`);
    for (const image of [...blockedUrls, 'data:image/png;base64,AA=']) {
      expect(formatTooltip({ image }, escape)).toBe(`<table><tr><td class="key">image</td><td class="value">${escape(image)}</td></tr></table>`);
    }
    expect(formatTooltip({ title: '<title>', image: '<img>', '<nested': { b: 1 }, skipped: undefined }, escape))
      .toBe('<h2>&lt;title></h2><table><tr><td class="key">image</td><td class="value">&lt;img></td></tr>'
        + '<tr><td class="key">&lt;nested</td><td class="value">{"b":1}</td></tr></table>');
    expect(formatTooltip(['a<', { b: 1 }], escape)).toBe('[a&lt;, {"b":1}]');
    expect(formatTooltip('<i>', escape)).toBe('&lt;i>');
    expect(formatTooltip({}, escape)).toBe('{}');
  });

  it('reports size changes and replies to SVG requests only on the supplied port', async () => {
    const { send, parent, renderSpec, observeSize } = startRuntime();
    const port = { postMessage: vi.fn(), close: vi.fn() };
    const [mount] = await renderSpec();
    const bounds = DOMRect.fromRect({ width: 640, height: 240 });
    vi.spyOn(mount, 'getBoundingClientRect').mockReturnValue(bounds);
    vi.spyOn(mount.querySelector('svg')!, 'getBoundingClientRect').mockReturnValue(bounds);
    observeSize();
    observeSize();
    expect(parent.postMessage.mock.calls.filter(([msg]) => msg.type === 'size')).toEqual([
      [{ type: 'size', renderId: 1, width: 640, height: 240 }, '*'],
    ]);
    const request = { type: 'svg', requestId: 'export' };
    send(request, window, [port]);
    expect(port.postMessage).not.toHaveBeenCalled();
    send(request, parent, [port]);
    await waitFor(() => expect(port.postMessage).toHaveBeenCalledWith({ svg: '<svg/>', width: 640, height: 240, blocked: false }));
    expect(parent.postMessage.mock.calls.some(([msg]) => 'svg' in msg)).toBe(false);
  });

  it('returns the refusal with the SVG on the same port, and ignores empty image URLs', async () => {
    const { send, renderSpec, parent } = startRuntime();
    const [, , { loader }] = await renderSpec();
    // Vega asks for an empty image field's URL: refuse it, but nothing linked was dropped.
    for (const uri of ['', '  ', null, undefined]) {
      await expect(loader.sanitize(uri, { context: 'image' })).rejects.toThrow();
    }
    expect(parent.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'blocked' }), '*');
    const first = { postMessage: vi.fn(), close: vi.fn() };
    send({ type: 'svg', requestId: 'a' }, parent, [first]);
    await waitFor(() => expect(first.postMessage).toHaveBeenCalledWith(expect.objectContaining({ blocked: false })));

    await expect(loader.sanitize('https://example.com/x.png', { context: 'image' })).rejects.toThrow();
    const second = { postMessage: vi.fn(), close: vi.fn() };
    send({ type: 'svg', requestId: 'b' }, parent, [second]);
    await waitFor(() => expect(second.postMessage).toHaveBeenCalledWith(expect.objectContaining({ blocked: true })));
  });

  it('reports embed errors and returns an error on the port when no chart is ready', async () => {
    const { send, embed, parent } = startRuntime();
    embed.mockRejectedValueOnce(new Error('Invalid chart'));
    send({ type: 'render', renderId: 1, spec: inlineSpec });
    await waitFor(() => expect(parent.postMessage).toHaveBeenCalledWith({
      type: 'error', renderId: 1, message: 'Invalid chart',
    }, '*'));
    const port = { postMessage: vi.fn(), close: vi.fn() };
    send({ type: 'svg', requestId: 'export' }, parent, [port]);
    expect(port.postMessage).toHaveBeenCalledWith({ error: 'Chart is not ready.' });
  });

  it('finalizes previous and superseded views and keeps the latest mount', async () => {
    const { send, embed, renderSpec, parent, makeResult } = startRuntime();
    await renderSpec();
    const previous = await embed.mock.results[0].value;
    const pending = Promise.withResolvers<ReturnType<typeof makeResult>>();
    embed.mockImplementationOnce(() => pending.promise);
    send({ type: 'render', renderId: 2, spec: inlineSpec });
    expect(previous.finalize).toHaveBeenCalledOnce();

    const [mount] = await renderSpec(3);
    const late = makeResult();
    pending.resolve(late);
    await waitFor(() => expect(late.finalize).toHaveBeenCalledOnce());
    expect(mount.isConnected).toBe(true);
    expect(parent.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'rendered', renderId: 2 }), '*');
  });
});

function notify(source: Window, data: object) {
  act(() => { window.dispatchEvent(new MessageEvent('message', { source, data })); });
}

describe('VegaLiteChart', () => {
  it('tracks its own frame and current render through resize, blocked resources, and errors', () => {
    const { rerender } = render(<VegaLiteChart title="Counts" spec={inlineSpec} />);
    const frame = screen.getByTitle<HTMLIFrameElement>('Counts');
    const child = frame.contentWindow!;
    const post = vi.spyOn(child, 'postMessage');
    expect(frame.style.height).toBe('320px');
    expect(screen.getByText('Chart')).toBeInTheDocument();
    notify(window, { type: 'ready' });
    expect(post).not.toHaveBeenCalled();
    notify(child, { type: 'ready' });
    const renderId = post.mock.calls[0][0].renderId;
    expect(post).toHaveBeenCalledWith({ type: 'render', renderId, fill: false, minHeight: 320, theme: 'light',
      spec: expect.objectContaining({ ...inlineSpec, width: 'container' }) }, '*');

    for (const [source, id] of [[window, renderId], [child, renderId - 1]] as const) {
      notify(source, { type: 'blocked', renderId: id });
      notify(source, { type: 'rendered', renderId: id, height: 60 });
    }
    expect(screen.queryByText(note)).toBeNull();
    expect(frame.style.height).toBe('320px');
    expect(screen.getByText('Chart')).toBeInTheDocument();
    notify(child, { type: 'blocked', renderId });
    expect(screen.getByText(note)).toHaveClass('text-muted-foreground');
    notify(child, { type: 'rendered', renderId, height: 240 });
    expect(screen.queryByText('Chart')).toBeNull();
    expect(frame.style.height).toBe('240px');
    notify(child, { type: 'size', renderId, height: 190 });
    expect(frame.style.height).toBe('190px');

    rerender(<VegaLiteChart title="Counts" spec={{ ...inlineSpec, mark: 'line' }} />);
    expect(screen.getByTitle('Counts')).toBe(frame);
    const nextId = post.mock.calls[1][0].renderId;
    expect(nextId).not.toBe(renderId);
    notify(child, { type: 'blocked', renderId });
    expect(screen.queryByText(note)).toBeNull();
    notify(child, { type: 'error', renderId: nextId, message: 'Invalid spec' });
    expect(screen.getByText('Invalid spec').tagName).toBe('PRE');
    expect(screen.queryByText('Chart')).toBeNull();
  });

  it('resends the current spec on every ready from its frame', () => {
    const { rerender } = render(<VegaLiteChart title="Counts" spec={inlineSpec} />);
    const child = screen.getByTitle<HTMLIFrameElement>('Counts').contentWindow!;
    const post = vi.spyOn(child, 'postMessage');
    notify(child, { type: 'ready' });
    rerender(<VegaLiteChart title="Counts" spec={{ mark: 'line' }} />);
    const previous = post.mock.lastCall![0];
    notify(child, { type: 'error', renderId: previous.renderId, message: 'Render failed' });
    post.mockClear();
    notify(window, { type: 'ready' });
    expect(post).not.toHaveBeenCalled();
    notify(child, { type: 'ready' });
    expect(post).toHaveBeenCalledOnce();
    const current = post.mock.lastCall![0];
    expect(current).toEqual({ ...previous, renderId: expect.any(Number) });
    expect(current.renderId).not.toBe(previous.renderId);
    expect(current.spec.mark).toBe('line');
    expect(screen.queryByText('Render failed')).toBeNull();
    notify(child, { type: 'rendered', renderId: previous.renderId });
    expect(screen.getByText('Chart')).toBeInTheDocument();
    notify(child, { type: 'rendered', renderId: current.renderId });
    expect(screen.queryByText('Chart')).toBeNull();
  });

  it('bubbles a cancelable Escape keydown from its own frame to the document', () => {
    render(<VegaLiteChart title="Counts" spec={inlineSpec} />);
    const frame = screen.getByTitle<HTMLIFrameElement>('Counts');
    const onKeyDown = vi.fn();
    document.addEventListener('keydown', onKeyDown);
    try {
      notify(window, { type: 'escape' });
      expect(onKeyDown).not.toHaveBeenCalled();
      notify(frame.contentWindow!, { type: 'escape' });
      expect(onKeyDown).toHaveBeenCalledOnce();
      const [event] = onKeyDown.mock.calls[0];
      expect(event).toBeInstanceOf(KeyboardEvent);
      expect(event).toMatchObject({ key: 'Escape', code: 'Escape', target: frame, bubbles: true, cancelable: true });
    } finally {
      document.removeEventListener('keydown', onKeyDown);
    }
  });

  it('reserves space for arcs and reuses the frame for theme and fullscreen changes', async () => {
    const spec = { mark: 'arc' };
    const { rerender } = render(<VegaLiteChart title="Arc" spec={spec} />);
    const frame = screen.getByTitle<HTMLIFrameElement>('Arc');
    expect(frame.style.height).toBe('380px');
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    notify(frame.contentWindow!, { type: 'ready' });
    expect(post.mock.lastCall![0].minHeight).toBe(380);
    await act(() => { document.documentElement.classList.add('dark'); });
    expect(post.mock.lastCall![0].spec.config.axis.labelColor).toBe('#a1a1aa');
    rerender(<VegaLiteChart title="Arc" spec={spec} fillContainer />);
    const { renderId, fill } = post.mock.lastCall![0];
    expect(fill).toBe(true);
    expect(post.mock.lastCall![0]).not.toHaveProperty('minHeight');
    expect(post.mock.lastCall![0].spec.height).toBe('container');
    notify(frame.contentWindow!, { type: 'rendered', renderId, height: 200 });
    expect(frame.style.height).toBe('100%');
  });
});
