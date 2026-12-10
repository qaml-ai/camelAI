import { beforeEach, describe, expect, it, vi } from 'vitest';

const getEnvMock = vi.fn();
const r2GetMock = vi.fn();

vi.mock('@/lib/cloudflare.server', () => ({ getEnv: getEnvMock }));
vi.mock('@/routes/api/workspaces.utils', () => ({
  requireWorkspaceAuth: vi.fn(async () => ({ orgId: 'org_123' })),
}));

const { loader: uploads } = await import('@/routes/api/workspaces.$id.uploads.$');
const { loader: outputs } = await import('@/routes/api/workspaces.$id.outputs.$');

// Uploads and outputs serve the Content-Type stored with the object, so the
// script/stylesheet check must follow that, not only the file name.
describe.each([['uploads', uploads], ['outputs', outputs]] as const)('%s raw files', (route, loader) => {
  beforeEach(() => {
    vi.clearAllMocks();
    getEnvMock.mockReturnValue({ R2_BUCKET: { get: r2GetMock } });
  });

  async function serve(name: string, contentType?: string) {
    r2GetMock.mockResolvedValue({
      body: new Response('x').body,
      size: 1,
      httpMetadata: contentType ? { contentType } : {},
    });
    return await loader({
      request: new Request(`https://camelai.dev/api/workspaces/ws_123/${route}/${name}`),
      context: {},
      params: { id: 'ws_123', '*': name },
    } as never);
  }

  it.each([
    ['payload', 'application/javascript'],
    ['notes.txt', 'text/javascript; charset=utf-8'],
    ['app.js', undefined],
    ['style.css', 'text/css'],
    ['theme', 'text/css; charset=utf-8'],
    ['site.css', undefined],
  ])('lets only camelAI load %s served as a script or stylesheet', async (name, contentType) => {
    const response = await serve(name, contentType);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
  });

  it.each([
    ['figure.png', 'image/png'],
    ['clip.mp4', undefined],
    ['font.woff2', 'font/woff2'],
  ])('keeps %s loadable by sandboxed previews', async (name, contentType) => {
    const response = await serve(name, contentType);
    expect(response.headers.get('Cross-Origin-Resource-Policy')).toBeNull();
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});
