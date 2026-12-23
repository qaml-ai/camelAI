import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
import type { Browser, ElementHandle, HTTPRequest, HTTPResponse, KeyInput, Page } from '@cloudflare/puppeteer';
import { parseTextSelector, queryBrowserText } from './browser-text-selector.js';
import type { CodeModeToolsProps } from './code-mode-tools.js';
import type { OrgDO } from './auth.js';
import {
  bufferToImageDataUrl,
  installDispatchRequestInterception,
  screenshotClip,
  screenshotViewport,
  truncateError,
} from './app-screenshot-capture.js';
import {
  buildWorkspaceAppHostIndex,
  buildWorkspaceAppUrl,
  isWorkspaceAppHostname,
  resolveWorkspaceAppRoute,
  type WorkspaceAppRoute,
  type WorkspaceAppFetcherEnv,
  type WorkspaceAppHostIndex,
} from './workspace-app-fetcher.js';
import { APP_PREVIEW_COOKIE, mintAppPreviewToken } from './app-preview-token.js';

export interface AppBrowserBindingEnv extends WorkspaceAppFetcherEnv {
  BROWSER?: Fetcher;
  ORG: DurableObjectNamespace<OrgDO>;
  /** Signs the short-lived preview cookie that admits the browser to a private app. */
  TOKEN_SIGNING_SECRET?: string;
  /** `kitesurf` (the default) or `chromium`: the engine a launch uses when the call names none. */
  APP_BROWSER_DEFAULT_ENGINE?: string;
}

/**
 * Browser Run engines. Kitesurf (Cloudflare's agent-first browser, free in
 * beta) is the default; Chromium is the explicit choice for what Kitesurf does
 * not do (WebGL, video, pixel-exact rendering, TLS-fingerprint bot checks).
 * A launch never switches engine on its own: a Kitesurf failure is reported
 * with the hint to relaunch with engine "chromium".
 */
export type AppBrowserEngine = 'kitesurf' | 'chromium';
export const APP_BROWSER_ENGINES: readonly AppBrowserEngine[] = ['kitesurf', 'chromium'];

export function resolveAppBrowserEngine(
  requested: unknown,
  env: Pick<AppBrowserBindingEnv, 'APP_BROWSER_DEFAULT_ENGINE'> = {},
): AppBrowserEngine {
  if (requested === undefined || requested === null || requested === '') {
    const configured = env.APP_BROWSER_DEFAULT_ENGINE?.trim().toLowerCase();
    if (!configured || configured === 'kitesurf') return 'kitesurf';
    if (configured === 'chromium') return 'chromium';
    throw new Error(`APP_BROWSER_DEFAULT_ENGINE is '${configured}': expected "kitesurf" or "chromium"`);
  }
  if (requested === 'kitesurf' || requested === 'chromium') return requested;
  throw new Error(`Invalid browser engine '${String(requested)}': expected "kitesurf" or "chromium"`);
}

const BROWSER_RUN_ACQUIRE_URL = 'https://fake.host/v1/devtools/browser';

/**
 * Acquire a Browser Run session on `engine` through the binding.
 * `@cloudflare/puppeteer`'s `launch()` cannot name an engine, so this makes
 * the same acquire request it does, plus `browser=kitesurf` (the parameter
 * Browser Run's CDP endpoint takes; Chromium is the request without it), and
 * then attaches with `puppeteer.connect`.
 */
export async function acquireBrowserRunSession(
  binding: Fetcher,
  engine: AppBrowserEngine,
  options: { keepAliveMs?: number } = {},
): Promise<string> {
  const url = new URL(BROWSER_RUN_ACQUIRE_URL);
  if (options.keepAliveMs) url.searchParams.set('keep_alive', String(options.keepAliveMs));
  if (engine === 'kitesurf') url.searchParams.set('browser', 'kitesurf');
  const response = await binding.fetch(url.toString(), { method: 'POST' });
  const text = await response.text();
  if (response.status !== 200) {
    throw new Error(
      `Unable to create a ${engine} browser: code: ${response.status}: message: ${text.slice(0, 300)}`
        + (engine === 'kitesurf' ? '. Relaunch with engine "chromium" to use Chromium instead.' : ''),
    );
  }
  let sessionId: unknown;
  try {
    sessionId = (JSON.parse(text) as { sessionId?: unknown }).sessionId;
  } catch {
    sessionId = undefined;
  }
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new Error(`Browser Run returned no ${engine} session id`);
  }
  return sessionId;
}

/** The preview cookie for one private app's origin: HttpOnly, host-only, never in a URL. */
export async function appPreviewCookie(
  env: Pick<AppBrowserBindingEnv, 'TOKEN_SIGNING_SECRET'>,
  context: AppBrowserBindingProps,
  origin: URL,
  route: WorkspaceAppRoute,
  now = Date.now(),
): Promise<{
  name: string;
  value: string;
  url: string;
  path: string;
  httpOnly: true;
  secure: boolean;
  sameSite: 'Lax';
  expires: number;
}> {
  const { token, expiresAt } = await mintAppPreviewToken(
    env.TOKEN_SIGNING_SECRET,
    { app: route.dispatchScriptName, org: context.orgId, ws: context.workspaceId, inst: route.appInstanceId ?? '' },
    { now },
  );
  return {
    name: APP_PREVIEW_COOKIE,
    value: token,
    url: origin.origin,
    path: '/',
    httpOnly: true,
    secure: origin.protocol === 'https:',
    sameSite: 'Lax',
    expires: Math.floor(expiresAt / 1000),
  };
}

/** Whether the app's URL is only reachable from this machine (local dev): the browser cannot reach it over the network. */
function isLoopbackAppHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '127.0.0.1';
}

export type AppBrowserBindingProps = Pick<CodeModeToolsProps, 'orgId' | 'workspaceId'>;

export const BROWSER_SESSION_MAX_LIFETIME_MS = 300_000;
export const BROWSER_SESSION_NAVIGATION_TIMEOUT_MS = 30_000;
export const BROWSER_SESSION_DEFAULT_ACTION_TIMEOUT_MS = 10_000;
export const BROWSER_SESSION_MAX_ACTION_TIMEOUT_MS = 60_000;
export const BROWSER_SESSION_MAX_LOG_ENTRIES = 200;
export const BROWSER_SESSION_MAX_TEXT_CHARS = 30_000;

// Soft, account-wide cap on concurrently active Browser Rendering sessions,
// enforced at launch() as a cost safety net. Cloudflare's hard account cap is
// 120 and the paid tier includes 10 concurrent browsers; 20 blocks runaway
// usage an order of magnitude below the hard cap while leaving headroom above
// the included tier for legitimate concurrent testing. It is read from the
// platform's account-global live session list (puppeteer.sessions).
export const BROWSER_MAX_ACTIVE_SESSIONS = 20;

// Per-workspace cap, enforced alongside the account cap. Keeps one workspace
// from monopolizing the account budget (or a runaway js_exec loop from denying
// browser tests to every other workspace) while still allowing a handful of
// parallel tests. Counted from the OrgDO per-workspace registry, reconciled
// against the live session list so leaked sessions self-heal.
export const BROWSER_MAX_ACTIVE_SESSIONS_PER_WORKSPACE = 5;

export interface AppBrowserLaunchInput {
  scriptName: string;
  path?: string;
  width?: number;
  height?: number;
  /** Browser Run engine; defaults to APP_BROWSER_DEFAULT_ENGINE, else kitesurf. */
  engine?: AppBrowserEngine;
}

export interface AppBrowserActionOptions {
  timeoutMs?: number;
}

export interface BrowserConsoleEntry {
  type: string;
  text: string;
}

export interface BrowserRequestFailure {
  url: string;
  method: string;
  status?: number;
  error?: string;
}

export interface AppBrowserSessionLogs {
  console: BrowserConsoleEntry[];
  pageErrors: string[];
  requestFailures: BrowserRequestFailure[];
  truncated: boolean;
}

function clampActionTimeout(timeoutMs: number | undefined): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    return BROWSER_SESSION_DEFAULT_ACTION_TIMEOUT_MS;
  }
  return Math.min(Math.max(Math.floor(timeoutMs), 100), BROWSER_SESSION_MAX_ACTION_TIMEOUT_MS);
}

function truncateText(value: string, maxChars = BROWSER_SESSION_MAX_TEXT_CHARS) {
  const maxLength = typeof maxChars === 'number' && maxChars >= 1
    ? Math.min(Math.floor(maxChars), BROWSER_SESSION_MAX_TEXT_CHARS)
    : BROWSER_SESSION_MAX_TEXT_CHARS;
  if (value.length <= maxLength) return { text: value, truncated: false };
  return { text: value.slice(0, maxLength), truncated: true, originalLength: value.length };
}

function toJsonSafe(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) ?? null;
  } catch {
    return String(value);
  }
}

function requireSelector(selector: unknown): string {
  if (typeof selector !== 'string' || !selector.trim()) {
    throw new Error('selector must be a non-empty string');
  }
  return selector;
}

/**
 * Throws if the account already has `cap` or more active Browser Rendering
 * sessions. `activeSessions` is the account-global live list from
 * `puppeteer.sessions` (a non-array is treated as zero). Pure so it can be
 * unit-tested without a live binding. Racy by nature — two simultaneous launches
 * can both observe the same count — which is acceptable for a cost safety net
 * well below the 120 hard cap.
 */
export function assertBrowserSessionCapacity(
  activeSessions: unknown,
  cap: number = BROWSER_MAX_ACTIVE_SESSIONS,
): number {
  const activeCount = Array.isArray(activeSessions) ? activeSessions.length : 0;
  if (activeCount >= cap) {
    throw new Error(
      `Too many browser sessions are active on this account (${activeCount}/${cap}). `
        + 'Wait for running tests to finish — sessions auto-close after 5 minutes — and try again.',
    );
  }
  return activeCount;
}

/**
 * Throws if this workspace already has `cap` or more active browser sessions.
 * `workspaceActiveCount` is the reconciled count from OrgDO.reconcileBrowserSessions.
 * Pure, and racy in the same benign way as the account-wide check.
 */
export function assertWorkspaceBrowserSessionCapacity(
  workspaceActiveCount: number,
  cap: number = BROWSER_MAX_ACTIVE_SESSIONS_PER_WORKSPACE,
): number {
  const count = Number.isFinite(workspaceActiveCount) ? workspaceActiveCount : 0;
  if (count >= cap) {
    throw new Error(
      `This workspace already has ${count}/${cap} browser sessions running. `
        + 'Close a session or wait for one to finish — sessions auto-close after 5 minutes — and try again.',
    );
  }
  return count;
}

export interface AppBrowserSessionInit {
  browser: Browser;
  page: Page;
  baseUrl: URL;
  hostIndex: WorkspaceAppHostIndex;
  logContext: Record<string, unknown>;
  remoteSessionId?: string | null;
  removeInterception?: () => void;
  /**
   * Gives the browser access to a private workspace app before it navigates
   * there (sets that app's preview cookie). Absent for sessions that reach
   * private apps by request interception instead.
   */
  authorizeNavigation?: (url: URL) => Promise<void>;
  /** The engine the session runs on, reported back to the caller. */
  engine?: AppBrowserEngine;
  maxLifetimeMs?: number;
  // Best-effort cleanup hook fired once when the session closes (any reason:
  // explicit close, lifetime expiry, or disposer). Used to drop the session
  // from the per-workspace registry. Failures are swallowed.
  onClose?: () => void | Promise<void>;
}

/**
 * Interactive browser session over Cloudflare Browser Rendering, scoped to one
 * deployed workspace app. Returned by `AppBrowserBinding.launch` as an RPC
 * target so `js_exec` code can drive it like a small Playwright script:
 * navigate, click, fill, wait for text/selectors, evaluate JS in the page,
 * capture screenshots, and read console/page errors accumulated so far.
 */
interface AppBrowserSessionState {
  readonly browser: Browser;
  readonly page: Page;
  readonly baseUrl: URL;
  readonly hostIndex: WorkspaceAppHostIndex;
  readonly logContext: Record<string, unknown>;
  readonly remoteSessionId: string | null;
  readonly removeInterception?: () => void;
  readonly authorizeNavigation?: (url: URL) => Promise<void>;
  readonly engine: AppBrowserEngine;
  readonly onClose?: () => void | Promise<void>;
  readonly lifetimeTimer: ReturnType<typeof setTimeout>;
  readonly consoleEntries: BrowserConsoleEntry[];
  readonly pageErrors: string[];
  readonly requestFailures: BrowserRequestFailure[];
  logsTruncated: boolean;
  closed: boolean;
  closedReason: string | null;
}

const appBrowserSessionStates = new WeakMap<AppBrowserSession, AppBrowserSessionState>();

function getBrowserSessionState(session: AppBrowserSession): AppBrowserSessionState {
  const state = appBrowserSessionStates.get(session);
  if (!state) {
    throw new Error('Browser session is not initialized');
  }
  return state;
}

function pushBrowserLog<T>(state: AppBrowserSessionState, list: T[], entry: T): void {
  if (list.length >= BROWSER_SESSION_MAX_LOG_ENTRIES) {
    state.logsTruncated = true;
    list.shift();
  }
  list.push(entry);
}

function attachBrowserLogListeners(state: AppBrowserSessionState): void {
  state.page.on('console', (message) => {
    pushBrowserLog(state, state.consoleEntries, {
      type: message.type(),
      text: truncateText(message.text(), 500).text,
    });
  });
  state.page.on('pageerror', (error) => {
    pushBrowserLog(state, state.pageErrors, truncateError(error, 1000));
  });
  state.page.on('requestfailed', (request) => {
    pushBrowserLog(state, state.requestFailures, {
      url: truncateText(request.url(), 300).text,
      method: request.method(),
      error: request.failure()?.errorText ?? 'failed',
    });
  });
  state.page.on('response', (response) => {
    if (response.status() >= 400) {
      pushBrowserLog(state, state.requestFailures, {
        url: truncateText(response.url(), 300).text,
        method: response.request().method(),
        status: response.status(),
      });
    }
  });
}

/**
 * A private app that refused the browser (the platform's access check sent it
 * to sign-in) fails the navigation with a reason, instead of handing the agent
 * a sign-in page as if it were the app.
 */
function assertPrivateAppAccessGranted(
  state: AppBrowserSessionState,
  targetUrl: string,
  finalUrl: string,
  status: number | null,
  redirectChainUrls: readonly string[] = [],
): void {
  if (!state.authorizeNavigation) return;
  const target = new URL(targetUrl);
  const route = resolveWorkspaceAppRoute(state.hostIndex, target.hostname);
  if (!route || route.isPublic) return;
  const redirectedToSignIn = [finalUrl, ...redirectChainUrls]
    .some((url) => isPlatformSignInUrl(state.hostIndex, url));
  if (redirectedToSignIn) {
    throw new Error(
      `the private app ${route.scriptName} did not accept the browser's preview credential on ${state.engine}`
        + ` (it redirected to sign-in${status === null ? '' : `, HTTP ${status}`})`
        + (state.engine === 'kitesurf' ? '. Relaunch with engine "chromium" if this persists.' : ''),
    );
  }
}

/**
 * The dispatcher's sign-in hop for a private app: the main app's
 * /auth/worker, or wherever that sends a browser with no session — /login
 * with redirect=/auth/worker..., or an identity proxy (Cloudflare Access on
 * staging) whose login URL carries /auth/worker as its return path.
 */
function isPlatformSignInUrl(hostIndex: WorkspaceAppHostIndex, value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (isWorkspaceAppHostname(hostIndex, url.hostname)) return false;
  if (url.pathname.startsWith('/auth/worker')) return true;
  for (const param of url.searchParams.values()) {
    if (param.startsWith('/auth/worker')) return true;
    try {
      if (new URL(param).pathname.startsWith('/auth/worker')) return true;
    } catch {
      // Not an absolute URL.
    }
  }
  return false;
}

/** The URLs a navigation was redirected through, when the engine reports them. */
function redirectChainUrls(response: HTTPResponse | null): string[] {
  if (typeof response?.request !== 'function') return [];
  return response.request().redirectChain().map((request) => request.url());
}

/** The engine a session runs on (module-scoped so it is not on the RPC surface). */
export function appBrowserSessionEngine(session: AppBrowserSession): AppBrowserEngine {
  return getBrowserSessionState(session).engine;
}

function ensureBrowserSessionOpen(state: AppBrowserSessionState): void {
  if (state.closed) {
    throw new Error(
      `Browser session is closed${state.closedReason ? ` (${state.closedReason})` : ''}. Launch a new session with env.BROWSER.launch(...).`,
    );
  }
}

async function runBrowserSessionAction<T>(
  state: AppBrowserSessionState,
  action: string,
  fn: () => Promise<T>,
): Promise<T> {
  ensureBrowserSessionOpen(state);
  try {
    return await fn();
  } catch (error) {
    throw new Error(`${action} failed: ${truncateError(error)}`);
  }
}

type ElementQuery = AppBrowserActionOptions & {
  mode: 'visible' | 'attached' | 'hidden' | 'control' | 'immediate';
};

async function browserElementHandle(page: Page, selector: string, { mode, timeoutMs }: ElementQuery) {
  const query = parseTextSelector(requireSelector(selector));
  if (mode === 'immediate') {
    return query ? page.evaluateHandle(queryBrowserText, query, 'first' as const) : page.$(selector);
  }
  const timeout = clampActionTimeout(timeoutMs);
  if (query) {
    const match = mode === 'hidden' || mode === 'control' ? mode : 'first' as const;
    return page.waitForFunction(queryBrowserText, { timeout }, query, match);
  }
  return page.waitForSelector(selector, {
    timeout,
    visible: mode === 'hidden' ? undefined : mode !== 'attached',
    hidden: mode === 'hidden' || undefined,
  });
}

// Reuse the handle returned by the wait. In particular, clearing a field
// can change the very text that identified it.
async function withBrowserElement<T>(
  state: AppBrowserSessionState,
  selector: string,
  options: ElementQuery,
  use: (element: ElementHandle<Element>) => Promise<T>,
  missing?: T,
): Promise<T> {
  const handle = await browserElementHandle(state.page, selector, options);
  try {
    const element = handle?.asElement();
    if (!element) {
      if (missing !== undefined) return missing;
      throw new Error(`No element matches ${selector}`);
    }
    return await use(element as ElementHandle<Element>);
  } finally {
    await handle?.dispose();
  }
}

function resolveBrowserTarget(state: AppBrowserSessionState, path: string | undefined): string {
  const trimmed = (path ?? '/').trim() || '/';
  let url: URL;
  if (/^https?:\/\//i.test(trimmed)) {
    url = new URL(trimmed);
  } else if (trimmed.startsWith('/')) {
    // Resolve relative to the app base. A protocol-relative path such as
    // "//other-host" (or "/\\other-host", which the URL parser normalizes to
    // "//") resolves to a *different* host, so the host allow-list check below
    // runs on the resolved URL for both branches — not just the absolute one.
    url = new URL(trimmed, state.baseUrl);
  } else {
    throw new Error('goto expects a path starting with "/" or a full workspace app URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`goto only supports http(s) targets; got ${url.protocol}`);
  }
  if (
    url.host !== state.baseUrl.host
    && !isWorkspaceAppHostname(state.hostIndex, url.hostname)
  ) {
    throw new Error(
      `goto only accepts paths or URLs on this workspace's app hosts; got ${url.hostname}`,
    );
  }
  return url.toString();
}

async function closeBrowserSessionInternal(
  state: AppBrowserSessionState,
  reason: string | null,
): Promise<void> {
  if (state.closed) return;
  state.closed = true;
  state.closedReason = reason;
  clearTimeout(state.lifetimeTimer);
  try {
    state.removeInterception?.();
  } catch {
    // best-effort cleanup
  }
  try {
    await state.page.close();
  } catch (error) {
    console.warn('[app-browser] page close failed', {
      ...state.logContext,
      error: truncateError(error),
    });
  }
  try {
    await state.browser.close();
  } catch (error) {
    console.warn('[app-browser] browser close failed', {
      ...state.logContext,
      error: truncateError(error),
    });
  }
  try {
    await state.onClose?.();
  } catch (error) {
    console.warn('[app-browser] onClose hook failed', {
      ...state.logContext,
      error: truncateError(error),
    });
  }
}

/**
 * Interactive headless browser session locked to the workspace's deployed apps.
 *
 * IMPORTANT: Keep all internal state in the module-scoped WeakMap and all
 * internal helpers module-scoped (never prototype methods or instance fields,
 * even TypeScript `private` ones) because Workers RPC exposes every own
 * property and prototype method on an `RpcTarget`.
 */
export class AppBrowserSession extends RpcTarget {
  constructor(init: AppBrowserSessionInit) {
    super();
    const maxLifetimeMs = init.maxLifetimeMs ?? BROWSER_SESSION_MAX_LIFETIME_MS;
    const state: AppBrowserSessionState = {
      browser: init.browser,
      page: init.page,
      baseUrl: init.baseUrl,
      hostIndex: init.hostIndex,
      logContext: init.logContext,
      remoteSessionId: init.remoteSessionId ?? null,
      removeInterception: init.removeInterception,
      authorizeNavigation: init.authorizeNavigation,
      engine: init.engine ?? 'chromium',
      onClose: init.onClose,
      lifetimeTimer: setTimeout(() => {
        void closeBrowserSessionInternal(
          state,
          `session exceeded the ${maxLifetimeMs}ms lifetime limit`,
        );
      }, maxLifetimeMs),
      consoleEntries: [],
      pageErrors: [],
      requestFailures: [],
      logsTruncated: false,
      closed: false,
      closedReason: null,
    };
    appBrowserSessionStates.set(this, state);
    attachBrowserLogListeners(state);
  }

  async goto(path?: string): Promise<{ url: string; status: number | null }> {
    const state = getBrowserSessionState(this);
    const targetUrl = resolveBrowserTarget(state, path);
    return await runBrowserSessionAction(state, `goto ${targetUrl}`, async () => {
      // Single committed navigation. Unlike the screenshot helper we do NOT wait
      // for networkidle: apps with SSE/long-polling/websockets never go idle, so
      // that would stall the full navigation timeout and then fire a *second*
      // goto — double-loading one-time URLs and route loaders with side effects.
      // Explicit waitForSelector/waitForText handle post-load dynamic content,
      // and HTTP error statuses are returned (not thrown) so tests can assert on
      // 404/500 pages.
      await state.authorizeNavigation?.(new URL(targetUrl));
      // Every top-level document this navigation requested, redirects
      // included: a sign-in hop can be followed by an identity provider's own
      // client-side redirects, which leave it out of the response's chain.
      const navigations: string[] = [];
      const onRequest = (request: HTTPRequest) => {
        if (request.isNavigationRequest() && request.frame() === state.page.mainFrame()) {
          navigations.push(request.url());
        }
      };
      state.page.on('request', onRequest);
      let response: HTTPResponse | null;
      try {
        response = await state.page.goto(targetUrl, {
          waitUntil: 'domcontentloaded',
          timeout: BROWSER_SESSION_NAVIGATION_TIMEOUT_MS,
        });
      } finally {
        state.page.off('request', onRequest);
      }
      const status = response?.status() ?? null;
      assertPrivateAppAccessGranted(state, targetUrl, state.page.url(), status, [
        ...redirectChainUrls(response),
        ...navigations,
      ]);
      return { url: state.page.url(), status };
    });
  }

  async click(selector: string, options?: AppBrowserActionOptions): Promise<{ ok: true }> {
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `click ${selector}`, async () => {
      await withBrowserElement(state, selector, { ...options, mode: 'visible' }, element => element.click());
      return { ok: true as const };
    });
  }

  async fill(
    selector: string,
    value: string,
    options?: AppBrowserActionOptions,
  ): Promise<{ ok: true }> {
    const text = typeof value === 'string' ? value : String(value ?? '');
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `fill ${selector}`, async () => {
      await withBrowserElement(state, selector, { ...options, mode: 'control' }, async (element) => {
        // Clear controlled inputs (e.g. React) through real key events.
        await element.click({ clickCount: 3 });
        await state.page.keyboard.press('Backspace');
        if (text) await element.type(text);
      });
      return { ok: true as const };
    });
  }

  async type(
    selector: string,
    text: string,
    options?: AppBrowserActionOptions,
  ): Promise<{ ok: true }> {
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `type into ${selector}`, async () => {
      await withBrowserElement(state, selector, { ...options, mode: 'control' },
        element => element.type(typeof text === 'string' ? text : String(text ?? '')));
      return { ok: true as const };
    });
  }

  async press(key: string, options?: { selector?: string } & AppBrowserActionOptions): Promise<{ ok: true }> {
    if (typeof key !== 'string' || !key.trim()) {
      throw new Error('key must be a non-empty string, e.g. "Enter"');
    }
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `press ${key}`, async () => {
      if (options?.selector) {
        await withBrowserElement(state, options.selector, { ...options, mode: 'control' }, element => element.focus());
      }
      await state.page.keyboard.press(key as KeyInput);
      return { ok: true as const };
    });
  }

  async select(
    selector: string,
    values: string | string[],
    options?: AppBrowserActionOptions,
  ): Promise<{ selected: string[] }> {
    const list = (Array.isArray(values) ? values : [values]).map((value) => String(value));
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `select ${selector}`, async () => {
      const selected = await withBrowserElement(state, selector, { ...options, mode: 'control' },
        element => element.select(...list));
      return { selected };
    });
  }

  async hover(selector: string, options?: AppBrowserActionOptions): Promise<{ ok: true }> {
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `hover ${selector}`, async () => {
      await withBrowserElement(state, selector, { ...options, mode: 'visible' }, element => element.hover());
      return { ok: true as const };
    });
  }

  async waitForSelector(
    selector: string,
    options?: { hidden?: boolean } & AppBrowserActionOptions,
  ): Promise<{ ok: true }> {
    const action = options?.hidden ? `wait for ${selector} to disappear` : `wait for ${selector}`;
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, action, async () => {
      const handle = await browserElementHandle(state.page, selector, {
        timeoutMs: options?.timeoutMs, mode: options?.hidden ? 'hidden' : 'visible',
      });
      await handle?.dispose();
      return { ok: true as const };
    });
  }

  async waitForText(text: string, options?: AppBrowserActionOptions): Promise<{ ok: true }> {
    if (typeof text !== 'string' || !text.trim()) {
      throw new Error('text must be a non-empty string');
    }
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `wait for text ${JSON.stringify(text)}`, async () => {
      await state.page.waitForFunction(
        (expected: string) => (document.body?.innerText ?? '').includes(expected),
        { timeout: clampActionTimeout(options?.timeoutMs) },
        text,
      );
      return { ok: true as const };
    });
  }

  async waitForFunction(expression: string, options?: AppBrowserActionOptions): Promise<{ ok: true }> {
    if (typeof expression !== 'string' || !expression.trim()) {
      throw new Error('expression must be a non-empty JavaScript string');
    }
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, 'waitForFunction', async () => {
      await state.page.waitForFunction(expression, {
        timeout: clampActionTimeout(options?.timeoutMs),
      });
      return { ok: true as const };
    });
  }

  async waitForTimeout(ms: number): Promise<{ ok: true; waitedMs: number }> {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
      throw new Error('ms must be a non-negative number of milliseconds, e.g. waitForTimeout(500)');
    }
    const waitedMs = Math.min(Math.floor(ms), BROWSER_SESSION_MAX_ACTION_TIMEOUT_MS);
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `wait ${waitedMs}ms`, async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, waitedMs));
      return { ok: true as const, waitedMs };
    });
  }

  async evaluate(expression: string): Promise<unknown> {
    if (typeof expression !== 'string' || !expression.trim()) {
      throw new Error('expression must be a non-empty JavaScript string');
    }
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, 'evaluate', async () => {
      const value = await state.page.evaluate(expression);
      return toJsonSafe(value);
    });
  }

  async textContent(
    selector?: string,
    options?: AppBrowserActionOptions & { maxChars?: number },
  ): Promise<{ text: string; truncated: boolean; originalLength?: number }> {
    const target = selector === undefined ? 'body' : selector;
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `read text of ${target}`, async () => {
      const raw = await withBrowserElement(state, target, { ...options, mode: 'attached' },
        element => element.evaluate(el => (el instanceof HTMLElement ? el.innerText : el.textContent) ?? ''));
      return truncateText(raw.trim(), options?.maxChars);
    });
  }

  async hasText(
    text: string,
    options?: { selector?: string },
  ): Promise<boolean> {
    if (typeof text !== 'string' || !text.trim()) {
      throw new Error('text must be a non-empty string');
    }
    const target = options?.selector === undefined ? 'body' : options.selector;
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `check text ${JSON.stringify(text)} in ${target}`, async () => {
      return withBrowserElement(state, target, { mode: 'immediate' }, element =>
        element.evaluate((el, expected) =>
          ((el instanceof HTMLElement ? el.innerText : el.textContent) ?? '').includes(expected), text), false);
    });
  }

  async getAttribute(
    selector: string,
    attribute: string,
    options?: AppBrowserActionOptions,
  ): Promise<string | null> {
    if (typeof attribute !== 'string' || !attribute.trim()) {
      throw new Error('attribute must be a non-empty string');
    }
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `read ${attribute} of ${selector}`, async () => {
      return withBrowserElement(state, selector, { ...options, mode: 'attached' },
        element => element.evaluate((el, name) => el.getAttribute(name), attribute));
    });
  }

  async count(selector: string): Promise<number> {
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `count ${selector}`, async () => {
      const query = parseTextSelector(requireSelector(selector));
      if (query) return await state.page.evaluate(queryBrowserText, query, 'count' as const) as number;
      return state.page.$$eval(selector, (elements) => elements.length);
    });
  }

  async exists(selector: string): Promise<boolean> {
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, `check ${selector}`, async () => {
      return withBrowserElement(state, selector, { mode: 'immediate' }, async () => true, false);
    });
  }

  async content(options?: {
    selector?: string;
    maxChars?: number;
  }): Promise<{ html: string; truncated: boolean; originalLength?: number }> {
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, 'read page content', async () => {
      const html = options?.selector
        ? await withBrowserElement(state, options.selector, { mode: 'immediate' },
          element => element.evaluate(el => el.outerHTML))
        : await state.page.content();
      const { text, ...metadata } = truncateText(html, options?.maxChars);
      return { html: text, ...metadata };
    });
  }

  async url(): Promise<string> {
    const state = getBrowserSessionState(this);
    ensureBrowserSessionOpen(state);
    return state.page.url();
  }

  async title(): Promise<string> {
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, 'read page title', () => state.page.title());
  }

  async screenshot(options?: {
    fullPage?: boolean;
  }): Promise<{ imageDataUrl: string; width: number; height: number }> {
    const state = getBrowserSessionState(this);
    return await runBrowserSessionAction(state, 'screenshot', async () => {
      const viewport = state.page.viewport();
      const width = viewport?.width ?? 1280;
      const height = viewport?.height ?? 720;
      const image = (await state.page.screenshot({
        type: 'jpeg',
        quality: 80,
        ...(options?.fullPage ? { fullPage: true } : { clip: screenshotClip(width, height) }),
      })) as Buffer;
      return { imageDataUrl: bufferToImageDataUrl(image), width, height };
    });
  }

  async logs(): Promise<AppBrowserSessionLogs> {
    const state = getBrowserSessionState(this);
    return {
      console: [...state.consoleEntries],
      pageErrors: [...state.pageErrors],
      requestFailures: [...state.requestFailures],
      truncated: state.logsTruncated,
    };
  }

  async close(): Promise<{ closed: true }> {
    await closeBrowserSessionInternal(getBrowserSessionState(this), null);
    return { closed: true as const };
  }

  sessionId(): string | null {
    return getBrowserSessionState(this).remoteSessionId;
  }

  async disconnect(): Promise<void> {
    const state = getBrowserSessionState(this);
    if (state.closed) return;
    state.closed = true;
    state.closedReason = 'session disconnected';
    clearTimeout(state.lifetimeTimer);
    try {
      state.removeInterception?.();
    } catch {
      // best-effort cleanup
    }
    try {
      await state.browser.disconnect();
    } catch (error) {
      console.warn('[app-browser] browser disconnect failed', {
        ...state.logContext,
        error: truncateError(error),
      });
    }
  }

  [Symbol.dispose](): void {
    const state = appBrowserSessionStates.get(this);
    if (state) {
      void closeBrowserSessionInternal(state, 'session disposed').catch(() => {});
    }
  }
}

/**
 * How a session reaches the workspace's private apps. Over the network (the
 * default): each private app the browser opens gets a short-lived preview
 * cookie on its own origin, re-minted on every call, so access holds between
 * tool calls (when no Worker is attached to the browser) and works on any
 * engine. Only an app on a loopback host (local dev, which a remote browser
 * cannot reach) falls back to routing the page's requests through the
 * dispatcher binding, which lasts only while a call is attached.
 */
async function installPrivateAppAccess(
  env: AppBrowserBindingEnv,
  context: AppBrowserBindingProps,
  page: Page,
  baseUrl: URL,
  hostIndex: WorkspaceAppHostIndex,
  hasPrivateApps: boolean,
): Promise<Pick<AppBrowserSessionInit, 'authorizeNavigation' | 'removeInterception'>> {
  if (!hasPrivateApps) return {};
  if (isLoopbackAppHost(baseUrl.hostname)) {
    if (!env.DISPATCHER) {
      throw new Error('Browser sessions for private apps on a local host require the DISPATCHER binding');
    }
    return {
      removeInterception: await installDispatchRequestInterception(
        page,
        env,
        context,
        hostIndex,
        { redirect: 'manual' },
      ),
    };
  }
  if (!env.TOKEN_SIGNING_SECRET?.trim()) {
    throw new Error('Browser sessions for private apps require TOKEN_SIGNING_SECRET to sign the preview credential');
  }
  const granted = new Map<string, number>();
  const authorizeNavigation = async (url: URL) => {
    const route = resolveWorkspaceAppRoute(hostIndex, url.hostname);
    if (!route || route.isPublic) return;
    if (route.orgId !== context.orgId || route.workspaceId !== context.workspaceId) {
      throw new Error('Workspace app access denied');
    }
    const now = Date.now();
    // Re-mint when less than a minute is left; a fresh cookie per call keeps
    // a driven session signed in and lets an abandoned one lapse.
    if ((granted.get(url.origin) ?? 0) - now > 60_000) return;
    const cookie = await appPreviewCookie(env, context, url, route, now);
    await page.setCookie(cookie);
    granted.set(url.origin, cookie.expires * 1000);
  };
  // Grant the session's own app now, so requests the page makes on its own
  // (polling, lazy chunks, a click's fetch after the call returned) carry it.
  await authorizeNavigation(baseUrl);
  return { authorizeNavigation };
}

function hasPrivateWorkspaceApps(hostIndex: WorkspaceAppHostIndex, scriptIsPublic: boolean): boolean {
  if (!scriptIsPublic) return true;
  for (const route of hostIndex.routesByHostname.values()) {
    if (!route.isPublic) return true;
  }
  return false;
}

export async function launchAppBrowserSession(
  env: AppBrowserBindingEnv,
  context: AppBrowserBindingProps,
  input: AppBrowserLaunchInput,
  options: { reconnectable?: boolean } = {},
): Promise<AppBrowserSession> {
  const scriptName = input.scriptName?.trim();
  if (!scriptName) {
    throw new Error('scriptName is required');
  }
  if (!env.BROWSER) {
    throw new Error('Browser sessions require the BROWSER binding');
  }
  const engine = resolveAppBrowserEngine(input.engine, env);

  const orgStub = env.ORG.get(env.ORG.idFromName(context.orgId));
  const script = await orgStub.getWorkerScript(scriptName);
  if (!script) {
    throw new Error(`App not found: ${scriptName}`);
  }
  if (script.workspace_id !== context.workspaceId) {
    throw new Error(`App ${scriptName} is not in this workspace`);
  }

  const baseUrl = new URL(await buildWorkspaceAppUrl(env, context, scriptName, '/'));
  const logContext = {
    scriptName,
    orgId: context.orgId,
    workspaceId: context.workspaceId,
    engine,
  };

  const { default: puppeteer } = await import('@cloudflare/puppeteer');

  let liveSessions: unknown[] | null = null;
  let workspaceSessionCount: number | null = null;
  try {
    const sessions = await puppeteer.sessions(env.BROWSER);
    liveSessions = Array.isArray(sessions) ? sessions : [];
    const liveIds = liveSessions
      .map((entry) => (entry as { sessionId?: unknown })?.sessionId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    workspaceSessionCount = await orgStub.reconcileBrowserSessions(
      context.workspaceId,
      liveIds,
    );
  } catch (error) {
    console.warn('[app-browser] session-capacity check failed; proceeding', {
      ...logContext,
      error: truncateError(error),
    });
  }
  if (liveSessions !== null) {
    assertBrowserSessionCapacity(liveSessions);
  }
  if (workspaceSessionCount !== null) {
    assertWorkspaceBrowserSessionCapacity(workspaceSessionCount);
  }

  const browserSessionId = await acquireBrowserRunSession(env.BROWSER, engine, {
    keepAliveMs: options.reconnectable ? BROWSER_SESSION_MAX_LIFETIME_MS : undefined,
  });
  let browser: Browser;
  try {
    browser = await puppeteer.connect(env.BROWSER, browserSessionId);
  } catch (error) {
    throw new Error(`Browser session launch failed on ${engine}: ${truncateError(error)}`);
  }
  try {
    const page = await browser.newPage();
    const viewport = screenshotViewport(input.width, input.height);
    await page.setViewport(viewport);
    page.setDefaultTimeout(BROWSER_SESSION_DEFAULT_ACTION_TIMEOUT_MS);

    const hostIndex = await buildWorkspaceAppHostIndex(env, context);
    const access = await installPrivateAppAccess(
      env,
      context,
      page,
      baseUrl,
      hostIndex,
      hasPrivateWorkspaceApps(hostIndex, script.is_public),
    );

    const session = new AppBrowserSession({
      browser,
      page,
      baseUrl,
      hostIndex,
      logContext,
      remoteSessionId: browserSessionId,
      ...access,
      engine,
      onClose: () => orgStub.removeBrowserSession(browserSessionId),
    });
    try {
      await session.goto(input.path ?? '/');
    } catch (error) {
      await session.close().catch(() => {});
      throw error;
    }
    await orgStub
      .recordBrowserSession(context.workspaceId, browserSessionId, {
        scriptName,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        engine,
      })
      .catch((error) => {
        if (options.reconnectable) throw error;
        console.warn('[app-browser] failed to record browser session', {
          ...logContext,
          error: truncateError(error),
        });
      });
    return session;
  } catch (error) {
    await browser.close().catch(() => {});
    const reason = truncateError(error);
    throw new Error(
      `Browser session launch failed on ${engine}: ${reason}`
        + (engine === 'kitesurf' && !reason.includes('engine "chromium"')
          ? ' (relaunch with engine "chromium" to use Chromium instead)'
          : ''),
    );
  }
}

export async function connectAppBrowserSession(
  env: AppBrowserBindingEnv,
  context: AppBrowserBindingProps,
  input: { sessionId: string; scriptName?: string; width?: number; height?: number },
): Promise<AppBrowserSession> {
  const sessionId = input.sessionId?.trim();
  if (!sessionId) {
    throw new Error('sessionId is required');
  }
  if (!env.BROWSER) {
    throw new Error('Browser sessions require the BROWSER binding');
  }

  const orgStub = env.ORG.get(env.ORG.idFromName(context.orgId));
  const recorded = await orgStub.getBrowserSession(context.workspaceId, sessionId);
  if (!recorded) {
    throw new Error('Browser session is unavailable in this workspace. Launch a new browser.');
  }
  // The current page may have navigated away from the app that relative paths target.
  const scriptName = input.scriptName?.trim() || recorded.scriptName;
  if (!scriptName) {
    throw new Error('This older browser session needs the launch app. Pass { session_id, script_name, method, args? } or launch a new browser.');
  }
  if (recorded.scriptName && scriptName !== recorded.scriptName) {
    throw new Error('script_name does not match the app for this browser session. Omit script_name to use the launch app.');
  }
  const script = await orgStub.getWorkerScript(scriptName);
  if (!script) {
    throw new Error(`App not found: ${scriptName}`);
  }
  if (script.workspace_id !== context.workspaceId) {
    throw new Error(`App ${scriptName} is not in this workspace`);
  }
  // Sessions recorded before engines were tracked ran on Chromium.
  const engine = resolveAppBrowserEngine(recorded.engine ?? 'chromium', env);

  const baseUrl = new URL(await buildWorkspaceAppUrl(env, context, scriptName, '/'));
  const logContext = {
    scriptName,
    orgId: context.orgId,
    workspaceId: context.workspaceId,
    browserSessionId: sessionId,
    engine,
  };
  const { default: puppeteer } = await import('@cloudflare/puppeteer');
  let browser: Browser;
  try {
    browser = await puppeteer.connect(env.BROWSER, sessionId);
  } catch (cause) {
    const ended = await puppeteer.history(env.BROWSER)
      .then((sessions) => sessions.find((session) => session.sessionId === sessionId && session.endTime), () => undefined);
    if (ended) {
      await orgStub.removeBrowserSession(sessionId);
      const reason = ended.closeReasonText ? ` (${ended.closeReasonText})` : '';
      throw new Error(`Browser session ended${reason}. Launch a new browser to continue.`, { cause });
    }
    throw new Error('Could not reconnect to the browser session. Retry the action on this session.', { cause });
  }
  try {
    const hostIndex = await buildWorkspaceAppHostIndex(env, context);
    const pages = await browser.pages();
    const page = pages.find((candidate) => {
      try {
        const hostname = new URL(candidate.url()).hostname;
        return hostname === baseUrl.hostname || isWorkspaceAppHostname(hostIndex, hostname);
      } catch {
        return false;
      }
    }) ?? pages.at(-1) ?? await browser.newPage();
    // Attaching resets the page's emulated viewport: restore the one the
    // session was launched with (an explicit width/height wins).
    await page.setViewport(screenshotViewport(
      input.width ?? recorded.viewportWidth ?? undefined,
      input.height ?? recorded.viewportHeight ?? undefined,
    ));
    page.setDefaultTimeout(BROWSER_SESSION_DEFAULT_ACTION_TIMEOUT_MS);

    const access = await installPrivateAppAccess(
      env,
      context,
      page,
      baseUrl,
      hostIndex,
      hasPrivateWorkspaceApps(hostIndex, script.is_public),
    );
    // Refresh the credential of the private app the page is on now, too.
    let current: URL | null = null;
    try {
      current = new URL(page.url());
    } catch {
      current = null;
    }
    if (current && (current.protocol === 'http:' || current.protocol === 'https:')) {
      await access.authorizeNavigation?.(current);
    }

    return new AppBrowserSession({
      browser,
      page,
      baseUrl,
      hostIndex,
      logContext,
      remoteSessionId: sessionId,
      ...access,
      engine,
      onClose: () => orgStub.removeBrowserSession(sessionId),
    });
  } catch (error) {
    await browser.disconnect().catch(() => {});
    throw new Error(`Browser session reconnect failed: ${truncateError(error)}`);
  }
}

/**
 * Virtual binding that launches interactive Browser Rendering sessions against
 * deployed workspace apps, so js_exec code can run Playwright-style UI tests.
 * Private apps route through the dispatcher service binding, mirroring
 * AppScreenshotBinding.
 *
 * IMPORTANT: Keep all internal helpers module-scoped (never prototype methods
 * or getters, even TypeScript `private` ones) because Workers RPC exposes
 * every method and getter on a `WorkerEntrypoint` prototype.
 */
export class AppBrowserBinding extends WorkerEntrypoint<
  AppBrowserBindingEnv,
  AppBrowserBindingProps
> {
  async launch(input: AppBrowserLaunchInput): Promise<AppBrowserSession> {
    return launchAppBrowserSession(this.env, this.ctx.props, input);
  }
}
