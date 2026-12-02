import { vi } from 'vitest';

/** Complete the live-migration R2 surface around existing asset/bundle fixtures.
 * These tests start with no live copies. Gate writes still use real conditional
 * semantics, while the caller's original mocks continue observing app data.
 */
export function liveMigrationBucket(base: {
  get: (key: string) => Promise<unknown>;
  put: (key: string, body: string | Uint8Array, options?: unknown) => Promise<unknown>;
}): R2Bucket {
  const gates = new Map<string, { body: string; etag: string }>();
  let revision = 0;
  return {
    get: vi.fn(async (key: string) => {
      if (!key.startsWith('dynamic-live-gate/')) {
        const object = await base.get(key);
        if (object && typeof object === 'object' && 'text' in object && typeof object.text === 'function') {
          const readText = object.text;
          return { ...object, json: async () => JSON.parse(await readText.call(object)) };
        }
        return object;
      }
      const object = gates.get(key);
      return object ? { etag: object.etag, text: async () => object.body,
        json: async () => JSON.parse(object.body) } : null;
    }),
    put: vi.fn(async (key: string, body: string | Uint8Array, options?: { onlyIf?: Headers | { etagMatches?: string } }) => {
      if (!key.startsWith('dynamic-live-gate/')) return base.put(key, body, options);
      if (typeof body !== 'string') throw new Error('Expected JSON gate body');
      const previous = gates.get(key);
      const condition = options?.onlyIf;
      if (condition instanceof Headers && condition.get('If-None-Match') === '*' && previous) return null;
      if (condition && !(condition instanceof Headers) && condition.etagMatches !== previous?.etag) return null;
      const object = { body, etag: `fixture-gate-${++revision}` };
      gates.set(key, object);
      return { etag: object.etag };
    }),
    list: vi.fn(async (options?: { prefix?: string }) => {
      if (!options?.prefix?.startsWith('dynamic-live/')) throw new Error('Unexpected R2 list prefix');
      return { objects: [], truncated: false, delimitedPrefixes: [] };
    }),
  } as unknown as R2Bucket;
}
