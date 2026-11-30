// @vitest-environment node
import { createHmac } from 'node:crypto';
import { Log, LogLevel, Miniflare } from 'miniflare';
import { describe, expect, it } from 'vitest';
import { buildWfpExportShimSource, WFP_EXPORT_SHIM_VERSION } from '../../workers/dispatcher/src/dynamic/export-shim';

const secret = 'synthetic-shim-runtime-secret';
const freezePath = '/__migrate/freeze';

function freezeRequest(objectId = 'name:synthetic-object') {
  const timestamp = Date.now();
  const signature = createHmac('sha256', secret).update(`${timestamp}:${freezePath}`).digest('hex');
  return { url: `https://shim.invalid${freezePath}?className=Store&objectId=${encodeURIComponent(objectId)}`,
    method: 'POST',
    headers: {
      'x-chiridion-migration-ts': String(timestamp),
      'x-chiridion-migration-sig': signature,
    },
  };
}

describe('generated WfP shim on real Durable Object storage', () => {
  it('recognizes the native namespace rejection before waking an unaddressable object', async () => {
    const invalidHex = 'a'.repeat(64);
    // The test-only probe reports the native validation metadata. No stub is
    // constructed, and the public generated shim has no such endpoint.
    const source = buildWfpExportShimSource({
      classNames: ['Store'], bindingMap: { STORE: 'Store' }, hmacSecret: secret,
    }).replace('async function dispatchShimRequest(request, env) {', `async function dispatchShimRequest(request, env) {
      if (new URL(request.url).pathname === "/native-error") {
        try { env.STORE.idFromString("${invalidHex}"); return Response.json({ accepted: true }); }
        catch (error) { return Response.json({ name: error.name, message: error.message }); }
      }`);
    const mf = new Miniflare({
      log: new Log(LogLevel.ERROR),
      modules: [{ type: 'ESModule', path: 'export-shim.js', contents: source }],
      compatibilityDate: '2026-07-13',
      durableObjects: { STORE: { className: 'Store', useSQLite: true } },
    });
    try {
      const native = await (await mf.dispatchFetch('https://shim.invalid/native-error')).json() as { name: string; message: string };
      expect(native).toEqual({ name: 'TypeError', message: expect.stringMatching(/^Durable Object ID is not valid for this namespace\.?$/i) });
      const { url, ...init } = freezeRequest(invalidHex);
      const response = await mf.dispatchFetch(url, init);
      const body = await response.json();
      expect(response.status).toBe(400);
      expect(body).toMatchObject({ errorCode: 'WFP_HEX_UNADDRESSABLE', retryable: false,
        unaddressableEvidence: { kind: 'namespace_id_rejected', bindingsChecked: 1 } });
    } finally {
      await mf.dispose();
    }
  }, 30_000);

  it.each([false, true])('freezes a real backend without confusing unavailable SQL with failure (useSQLite=%s)', async (useSQLite) => {
    const mf = new Miniflare({
      log: new Log(LogLevel.ERROR),
      modules: [{
        type: 'ESModule', path: 'export-shim.js',
        contents: buildWfpExportShimSource({
          classNames: ['Store'], bindingMap: { STORE: 'Store' }, hmacSecret: secret,
        }),
      }],
      compatibilityDate: '2026-07-13',
      durableObjects: { STORE: { className: 'Store', useSQLite } },
    });
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { url, ...init } = freezeRequest();
        const response = await mf.dispatchFetch(url, init);
        const body = await response.text();
        expect(response.status, body).toBe(200);
        expect(response.headers.get('x-chiridion-shim-version')).toBe(String(WFP_EXPORT_SHIM_VERSION));
        const payload = JSON.parse(body) as Record<string, unknown>;
        expect(payload).toMatchObject({
          ok: true, alarmMs: null, kvCount: 0, schema: [], tables: [], sqliteSequence: [],
        });
        expect(payload.hexId).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));
        expect(typeof payload.databaseSize).toBe('number');
        if (!useSQLite) expect(payload.databaseSize).toBe(0);
      }
    } finally {
      await mf.dispose();
    }
  }, 30_000);
});
