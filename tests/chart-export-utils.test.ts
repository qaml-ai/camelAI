import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  exportAsPng,
  exportAsSvg,
  exportDataAsCsv,
  hasExtractableData,
  hasSvgExportSupport,
} from '@/components/chat-file-preview/notebook-preview/chart-export-utils';

import { renderVegaLitePngForPdf } from '@/components/chat-file-preview/notebook-preview/chart-runtime';
import {
  chartFrameSelector, CHART_FRAME_TIMEOUT_MS, requestChartSvg,
} from '@/components/chat-file-preview/notebook-preview/chart-frame';

const svgResult = { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="240"/>', width: 640, height: 240 };

function stubRasterization() {
  const drawImage = vi.fn();
  const imageSrc = vi.fn();
  vi.stubGlobal('Image', class {
    onload?: () => void;
    set src(value: string) { imageSrc(value); this.onload?.(); }
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    scale: vi.fn(), drawImage,
  } as unknown as CanvasRenderingContext2D);
  const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => {
    callback(new Blob(['png'], { type: 'image/png' }));
  });
  return { drawImage, toBlob, imageSrc };
}

function frameMessages(frame: HTMLIFrameElement, svgReply: object = svgResult) {
  const notify = (data: object, source = frame.contentWindow) => {
    window.dispatchEvent(new MessageEvent('message', { data, source }));
  };
  const post = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation((data, _target, ports?: Transferable[]) => {
    if (data.type === 'svg') {
      expect(ports).toHaveLength(1);
      const port = ports![0] as MessagePort;
      port.postMessage(svgReply);
      port.close();
    }
  });
  return { notify, post };
}

async function readBlobText(blob: Blob): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob.'));
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.readAsText(blob);
  });
}

describe('chart export utils', () => {
  let exportedBlob: Blob | null = null;

  beforeEach(() => {
    exportedBlob = null;

    if (typeof URL.createObjectURL !== 'function') {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: () => 'blob:mock-url',
      });
    }

    if (typeof URL.revokeObjectURL !== 'function') {
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: () => {},
      });
    }

    vi.spyOn(URL, 'createObjectURL').mockImplementation((value: Blob | MediaSource) => {
      if (value instanceof Blob) {
        exportedBlob = value;
      }
      return 'blob:mock-url';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.querySelectorAll('[data-test-chart-container]').forEach(node => node.remove());
  });

  it.each(['svg', 'png'] as const)('downloads %s from the frame over a private port', async (format) => {
    const container = document.createElement('div');
    container.dataset.testChartContainer = '';
    // The first SVG in the product document belongs to a different UI element.
    container.innerHTML = '<svg id="unrelated"></svg><iframe data-notebook-chart-frame></iframe>';
    document.body.appendChild(container);
    const frame = container.querySelector('iframe')!;
    const { post } = frameMessages(frame);
    const { drawImage, toBlob, imageSrc } = stubRasterization();
    const download = format === 'png' ? exportAsPng : exportAsSvg;
    await download('vegalite', { current: container }, 'Counts');
    expect(post).toHaveBeenCalledWith({ type: 'svg', requestId: expect.any(String) }, '*', [expect.anything()]);
    expect(container.querySelectorAll('svg')).toHaveLength(1);
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
    const [sourceBlob] = vi.mocked(URL.createObjectURL).mock.calls[0];
    expect(await readBlobText(sourceBlob as Blob)).toBe(svgResult.svg);
    if (format === 'png') {
      expect(imageSrc).toHaveBeenCalledWith('blob:mock-url');
      expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 640, 240);
      expect(toBlob.mock.instances[0]).toMatchObject({ width: 1280, height: 480 });
      expect(exportedBlob!.type).toBe('image/png');
    } else {
      expect(drawImage).not.toHaveBeenCalled();
      expect(exportedBlob!.type).toBe('image/svg+xml;charset=utf-8');
    }
  });

  it('exports PDF charts through a light-themed offscreen frame and removes it', async () => {
    stubRasterization();
    const pending = renderVegaLitePngForPdf({ mark: 'bar' }, 'Counts');
    const frame = document.querySelector<HTMLIFrameElement>(chartFrameSelector)!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.src).toMatch(/^data:text\/html;charset=utf-8;base64,[A-Za-z0-9+/=]+$/);
    expect(atob(frame.src.split(',')[1])).toContain('Content-Security-Policy');
    expect(frame).not.toHaveAttribute('srcdoc');
    expect(frame.title).toBe('Counts');
    expect(frame.style.width).toBe('1100px');
    const { post, notify } = frameMessages(frame);
    notify({ type: 'ready' }, window);
    expect(post).not.toHaveBeenCalled();
    notify({ type: 'ready' });
    const { renderId } = post.mock.calls[0][0];
    expect(post).toHaveBeenCalledWith({ type: 'render', renderId, fill: false, minHeight: 320, theme: 'light',
      spec: expect.objectContaining({ mark: 'bar', config: expect.objectContaining({
        axis: expect.objectContaining({ labelColor: '#475569' }),
      }) }) }, '*');
    notify({ type: 'rendered', renderId: renderId + 1 });
    expect(post).toHaveBeenCalledTimes(1);
    notify({ type: 'rendered', renderId });
    await expect(pending).resolves.toEqual({ src: 'data:image/png;base64,cG5n', width: 640, height: 240, linkedResourcesMissing: false });
    expect(post.mock.lastCall![0].type).toBe('svg');
    expect(frame.isConnected).toBe(false);
  });

  it('reports linked data the PDF frame refused, before or after the render', async () => {
    for (const when of ['before', 'after'] as const) {
      stubRasterization();
      const pending = renderVegaLitePngForPdf({ mark: 'bar' }, 'Forecast');
      const frame = document.querySelector<HTMLIFrameElement>(chartFrameSelector)!;
      const { post, notify } = frameMessages(frame);
      notify({ type: 'ready' });
      const { renderId } = post.mock.calls[0][0];
      notify({ type: 'blocked', renderId: renderId + 1 });
      notify({ type: 'blocked', renderId }, window);
      if (when === 'before') notify({ type: 'blocked', renderId });
      notify({ type: 'rendered', renderId });
      if (when === 'after') notify({ type: 'blocked', renderId });
      await expect(pending).resolves.toMatchObject({ linkedResourcesMissing: true });
      expect(frame.isConnected).toBe(false);
    }
  });

  it('takes a refusal reported with the SVG, whatever the window message order', async () => {
    stubRasterization();
    const pending = renderVegaLitePngForPdf({ mark: 'bar' }, 'Forecast');
    const frame = document.querySelector<HTMLIFrameElement>(chartFrameSelector)!;
    const { post, notify } = frameMessages(frame, { ...svgResult, blocked: true });
    notify({ type: 'ready' });
    notify({ type: 'rendered', renderId: post.mock.calls[0][0].renderId });
    await expect(pending).resolves.toMatchObject({ linkedResourcesMissing: true });
  });

  it.each(['libraries', 'render', 'svg', 'timeout'])('removes the PDF frame on %s failure', async (failure) => {
    vi.useFakeTimers();
    const pending = renderVegaLitePngForPdf({});
    const frame = document.querySelector<HTMLIFrameElement>(chartFrameSelector)!;
    const { post, notify } = frameMessages(frame, { error: 'SVG failed' });
    const rejected = expect(pending).rejects.toThrow(/failed|timed out/);
    if (failure === 'timeout') {
      await vi.advanceTimersByTimeAsync(CHART_FRAME_TIMEOUT_MS);
    } else if (failure === 'libraries') {
      notify({ type: 'error', message: 'Libraries failed' });
    } else {
      notify({ type: 'ready' });
      const { renderId } = post.mock.calls[0][0];
      notify(failure === 'svg' ? { type: 'rendered', renderId } : { type: 'error', renderId, message: 'Render failed' });
    }
    await rejected;
    expect(frame.isConnected).toBe(false);
  });

  it('bounds an unanswered SVG request', async () => {
    vi.useFakeTimers();
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    try {
      vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {});
      const rejected = expect(requestChartSvg(frame)).rejects.toThrow('Chart SVG request timed out.');
      await vi.advanceTimersByTimeAsync(CHART_FRAME_TIMEOUT_MS);
      await rejected;
    } finally {
      frame.remove();
    }
  });

  it('uses top-level data.name to choose the Vega dataset for CSV export', async () => {
    exportDataAsCsv(
      'vegalite',
      {
        data: { name: 'sales_rows' },
        datasets: {
          unrelated_rows: [{ wrong: 'skip-me' }],
          sales_rows: [
            { month: 'Jan', total: 10 },
            { month: 'Feb', total: 15 },
          ],
        },
      },
      'Monthly sales'
    );

    expect(exportedBlob).not.toBeNull();
    const csv = await readBlobText(exportedBlob!);

    expect(csv).toContain('month,total');
    expect(csv).toContain('Jan,10');
    expect(csv).toContain('Feb,15');
    expect(csv).not.toContain('skip-me');
    expect(csv).not.toContain('wrong');
  });

  it('uses layer-level data.name to choose the Vega dataset for CSV export', async () => {
    exportDataAsCsv(
      'vegalite',
      {
        layer: [
          {
            mark: 'line',
            data: { name: 'layer_rows' },
          },
        ],
        datasets: {
          first_rows: [{ value: 'not-selected' }],
          layer_rows: [{ value: 42 }],
        },
      },
      'Layered chart'
    );

    expect(exportedBlob).not.toBeNull();
    const csv = await readBlobText(exportedBlob!);

    expect(csv).toContain('value');
    expect(csv).toContain('42');
    expect(csv).not.toContain('not-selected');
  });

  it('flags plotly svg export support based on trace types', () => {
    expect(hasSvgExportSupport('vegalite', {})).toBe(true);
    expect(hasSvgExportSupport('plotly', { data: [{ type: 'scatter' }] })).toBe(true);
    expect(hasSvgExportSupport('plotly', { data: [{ type: 'scattergl' }] })).toBe(false);
    expect(hasSvgExportSupport('plotly', { data: [{ type: 'surface' }] })).toBe(false);
    expect(
      hasSvgExportSupport('plotly', {
        data: [{ type: 'scatter' }, { type: 'scattergl' }],
      })
    ).toBe(false);
  });

  it('checks plotly CSV availability without iterating all trace points', () => {
    const guardedPoints = new Proxy(['x0'], {
      get(target, prop, receiver) {
        if (prop === 'length') {
          return Reflect.get(target, prop, receiver);
        }
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          throw new Error('point iteration should not happen during shape checks');
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    expect(() => hasExtractableData('plotly', { data: [{ x: guardedPoints }] })).not.toThrow();
    expect(hasExtractableData('plotly', { data: [{ x: guardedPoints }] })).toBe(true);
  });
});
