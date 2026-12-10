'use client';

export type ThemeMode = 'light' | 'dark';

export interface PlotlyApi {
  newPlot: (
    root: HTMLElement,
    data: unknown[],
    layout?: Record<string, unknown>,
    config?: Record<string, unknown>
  ) => Promise<unknown>;
  purge?: (root: HTMLElement) => void;
  toImage?: (
    root: HTMLElement,
    options?: Record<string, unknown>
  ) => Promise<string>;
  Plots?: {
    resize?: (root: HTMLElement) => Promise<unknown> | void;
  };
}

export interface PlotlyWindow extends Window {
  Plotly?: PlotlyApi;
}

export interface PdfImageAsset {
  src: string;
  width: number;
  height: number;
}
