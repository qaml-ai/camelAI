'use client';

import { cn } from '@/lib/utils';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { buildChartFrameUrl, chartFrameAttributes, inlineChartMinHeight, postChartRender } from './chart-frame';
import { buildThemedSpec, getCurrentTheme, type ThemeMode } from './chart-runtime';
import { PlotlyPlaceholder } from './plotly-placeholder';

interface VegaLiteChartProps {
  spec: Record<string, unknown>;
  title: string;
  fillContainer?: boolean;
}

export function VegaLiteChart({ spec, title, fillContainer = false }: VegaLiteChartProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const libraries = useRef<'loading' | 'ready' | 'failed'>('loading');
  const sequence = useRef(0);
  const [height, setHeight] = useState<number>();
  const [isLoading, setIsLoading] = useState(true);
  const [hasBlockedResources, setHasBlockedResources] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [theme, setTheme] = useState<ThemeMode>(() => getCurrentTheme());

  useEffect(() => {
    const root = document.documentElement;
    const syncTheme = () => setTheme(getCurrentTheme());
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const frame = frameRef.current!;
    let renderId: number;

    function showLoading() {
      setError(null);
      setIsLoading(true);
      setHasBlockedResources(false);
    }

    function showError(message: string) {
      setError(message);
      setIsLoading(false);
    }

    function renderChart() {
      renderId = ++sequence.current;
      showLoading();
      try {
        postChartRender(frame, renderId, buildThemedSpec(spec, theme, fillContainer), fillContainer, theme);
      } catch (err) {
        showError(err instanceof Error ? err.message : 'Failed to render Vega-Lite chart.');
      }
    }

    function onMessage({ source, data }: MessageEvent) {
      if (!frame.contentWindow || source !== frame.contentWindow || !data) return;
      if (data.type === 'ready') {
        libraries.current = 'ready';
        renderChart();
      } else if (data.type === 'escape') {
        frame.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Escape', code: 'Escape', bubbles: true, cancelable: true,
        }));
      } else if (data.type === 'error' && data.renderId === undefined) {
        libraries.current = 'failed';
        showError(String(data.message));
      } else if (data.renderId === renderId && libraries.current === 'ready') {
        if (data.type === 'blocked') setHasBlockedResources(true);
        if (data.type === 'error') showError(String(data.message));
        if (data.type === 'rendered' || data.type === 'size') {
          if (Number.isFinite(data.height) && data.height > 0) setHeight(data.height);
          if (data.type === 'rendered') setIsLoading(false);
        }
      }
    }

    window.addEventListener('message', onMessage);
    if (libraries.current === 'ready') {
      renderChart();
    } else if (!frame.hasAttribute('src') || libraries.current === 'failed') {
      libraries.current = 'loading';
      showLoading();
      // Install the listener before navigation, including on first hydration.
      frame.src = buildChartFrameUrl();
    }
    return () => window.removeEventListener('message', onMessage);
  }, [fillContainer, spec, theme]);

  return (
    <div className={cn('relative w-full min-w-0', fillContainer && 'mx-auto h-full max-w-[1800px]')}>
      {isLoading ? (
        <div className="absolute inset-0">
          <PlotlyPlaceholder />
        </div>
      ) : null}
      <iframe
        {...chartFrameAttributes}
        ref={frameRef}
        title={title}
        style={{ height: fillContainer ? '100%' : height ?? inlineChartMinHeight(spec) }}
        className={cn('block w-full min-w-0 border-0 bg-transparent', isLoading && 'opacity-0')}
      />
      {hasBlockedResources ? (
        <p className="mt-2 text-xs text-muted-foreground">
          This chart's linked data or images aren't shown. Previews only load what's saved in the notebook.
        </p>
      ) : null}
      {error ? (
        <pre className="overflow-auto rounded border border-red-200 bg-red-50 p-3 font-mono text-xs whitespace-pre-wrap text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
          {error}
        </pre>
      ) : null}
    </div>
  );
}
