import runtime from './chart-frame-runtime.js?raw';
import { VEGA_CDN_URL, VEGA_LITE_CDN_URL, VEGA_EMBED_CDN_URL } from './chart-runtime-loader';
import { hasArcMark } from './chart-runtime-theme';
import type { ThemeMode } from './chart-runtime-types';

const libraries = [VEGA_CDN_URL, VEGA_LITE_CDN_URL, VEGA_EMBED_CDN_URL];
export const chartFrameAttributes = {
  sandbox: 'allow-scripts',
  referrerPolicy: 'no-referrer',
  'data-notebook-chart-frame': '',
} as const;
export const chartFrameSelector = 'iframe[data-notebook-chart-frame]';
export const CHART_FRAME_TIMEOUT_MS = 5_000;

export function buildChartFrameDocument(): string {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const policy = `default-src 'none'; script-src 'nonce-${nonce}' 'unsafe-eval' ${libraries.join(' ')}; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'`;
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}">
<style>
html,body { margin:0; height:100%; overflow:hidden; background:transparent; font: 12px system-ui, sans-serif }
#chart > div { width:100%; min-width:0; background:transparent }
#chart.fill, #chart.fill > div { height:100% }
</style></head><body><div id="chart"></div>
<script nonce="${nonce}">${runtime}</script>
${libraries.map(src => `<script src="${src}" crossorigin="anonymous" referrerpolicy="no-referrer"></script>`).join('\n')}
</body></html>`;
}

// A data document has its own base URL, so the chart never sees the page's URL. Base64 keeps
// that URL valid inside the unquoted url(<location>#id) Vega writes for gradient fills.
export function buildChartFrameUrl(): string {
  const bytes = new TextEncoder().encode(buildChartFrameDocument());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return 'data:text/html;charset=utf-8;base64,' + btoa(binary);
}

export function inlineChartMinHeight(spec: Record<string, unknown>): number {
  return hasArcMark(spec) ? 380 : 320;
}

export function postChartRender(
  frame: HTMLIFrameElement,
  renderId: number,
  spec: Record<string, unknown>,
  fill: boolean,
  theme: ThemeMode,
) {
  const inlineSize = fill ? {} : { minHeight: inlineChartMinHeight(spec) };
  frame.contentWindow!.postMessage({ type: 'render', renderId, spec, fill, theme, ...inlineSize }, '*');
}

export interface ChartSvg {
  svg: string;
  width: number;
  height: number;
  /** The chart's linked data or images were refused, so the SVG may be incomplete. */
  blocked: boolean;
}

export async function requestChartSvg(frame: HTMLIFrameElement): Promise<ChartSvg> {
  const { port1, port2 } = new MessageChannel();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<ChartSvg>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Chart SVG request timed out.')), CHART_FRAME_TIMEOUT_MS);
      port1.onmessage = ({ data }) => {
        if (typeof data?.svg === 'string' && Number.isFinite(data.width) && data.width > 0
          && Number.isFinite(data.height) && data.height > 0) {
          resolve({ svg: data.svg, width: data.width, height: data.height, blocked: data.blocked === true });
        } else {
          reject(new Error(typeof data?.error === 'string' ? data.error : 'Invalid chart SVG response.'));
        }
      };
      frame.contentWindow!.postMessage({ type: 'svg', requestId: crypto.randomUUID() }, '*', [port2]);
    });
  } finally {
    clearTimeout(timer);
    port1.close();
    port2.close();
  }
}
