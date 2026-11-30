// @vitest-environment node
import { createHmac } from 'node:crypto';
import { Log, LogLevel, Miniflare } from 'miniflare';
import { describe, expect, it } from 'vitest';
import { buildWfpExportShimSource, WFP_EXPORT_SHIM_VERSION } from '../../workers/dispatcher/src/dynamic/export-shim';

const secret = 'synthetic-shim-runtime-secret';
const freezePath = '/__migrate/freeze';

function freezeRequest() {
  const timestamp = Date.now();
  const signature = createHmac('sha256', secret).update(`${timestamp}:${freezePath}`).digest('hex');
  return { url: `https://shim.invalid${freezePath}?className=Store&objectId=name%3Asynthetic-object`,
    method: 'POST',
    headers: {
      'x-chiridion-migration-ts': String(timestamp),
      'x-chiridion-migration-sig': signature,
    },
  };
}

describe('generated WfP shim on real Durable Object storage', () => {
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
