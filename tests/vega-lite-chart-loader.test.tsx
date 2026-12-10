import { describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { buildChartFrameDocument } from '@/components/chat-file-preview/notebook-preview/chart-frame';
import { VegaLiteChart } from '@/components/chat-file-preview/notebook-preview/vega-lite-chart';

const scripts = [
  'https://cdn.jsdelivr.net/npm/vega@6',
  'https://cdn.jsdelivr.net/npm/vega-lite@6',
  'https://cdn.jsdelivr.net/npm/vega-embed@7',
];

describe('notebook chart frame', () => {
  it('puts the exact CSP first, nonces only its runtime, and loads the three classic scripts in order', () => {
    const parse = () => new DOMParser().parseFromString(buildChartFrameDocument(), 'text/html');
    const doc = parse();
    const meta = doc.head.firstElementChild!;
    expect(meta.tagName).toBe('META');
    expect(meta.getAttribute('http-equiv')).toBe('Content-Security-Policy');
    const [runtime, ...externals] = Array.from(doc.scripts);
    const nonce = runtime.getAttribute('nonce');
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{24}$/);
    expect(parse().querySelector('script')!.getAttribute('nonce')).not.toBe(nonce);
    expect(meta.getAttribute('content')).toBe(`default-src 'none'; script-src 'nonce-${nonce}' 'unsafe-eval' ${scripts.join(' ')}; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'`);
    expect(runtime.hasAttribute('src')).toBe(false);
    expect(externals.map(script => script.src)).toEqual(scripts);
    for (const script of externals) {
      expect(script.hasAttribute('nonce') || script.async || script.defer || script.type === 'module').toBeFalsy();
    }
  });

  it('sandboxes the preview, reports bootstrap errors and retries loading on a new spec', () => {
    const { rerender } = render(<VegaLiteChart spec={{ mark: 'bar' }} title="Example chart" />);
    const frame = screen.getByTitle<HTMLIFrameElement>('Example chart');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.hasAttribute('data-notebook-chart-frame')).toBe(true);
    const initial = frame.src;
    expect(initial).toMatch(/^data:text\/html;charset=utf-8;base64,[A-Za-z0-9+/=]+$/);
    expect(atob(initial.split(',')[1])).toMatch(/^<!doctype html>/);
    expect(frame).not.toHaveAttribute('srcdoc');
    act(() => { window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow, data: { type: 'error', message: 'Failed to load the Vega chart libraries.' },
    })); });
    expect(screen.getByText('Failed to load the Vega chart libraries.')).toBeInTheDocument();
    rerender(<VegaLiteChart spec={{ mark: 'line' }} title="Example chart" />);
    expect(frame.src).not.toBe(initial);
    expect(document.querySelector('script[src*="vega"]')).toBeNull();
  });
});
