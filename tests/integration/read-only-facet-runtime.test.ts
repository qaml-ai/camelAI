import { afterEach, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';

const instances: Miniflare[] = [];
afterEach(async () => { await Promise.all(instances.splice(0).map((instance) => instance.dispose())); });

const capability = 'synthetic-operator-capability';
const bundleKey = 'normal-bundle:original-sha:original-env';
// The constructor deliberately writes. Destination startup is allowed, but a
// warm observer must not reconstruct the app or invoke a second startup path.
const facetSource = `
  import { DurableObject } from 'cloudflare:workers';
  export class Customer extends DurableObject {
    constructor(ctx, env) {
      super(ctx, env);
      ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS constructions (n INTEGER)');
      ctx.storage.sql.exec('INSERT INTO constructions VALUES (1)');
      ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS items (value TEXT)');
      if (ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM items').one().n === 0) {
        ctx.storage.sql.exec("INSERT INTO items VALUES ('first'), ('second')");
      }
    }
    #snapshot() {
      return {
        constructions: this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM constructions').one().n,
        items: this.ctx.storage.sql.exec('SELECT value FROM items ORDER BY value').toArray(),
      };
    }
    normalRequest() { return this.#snapshot(); }
    __chiridionReadOnlySnapshot(key, maxBytes) {
      if (key !== ${JSON.stringify(capability)} || maxBytes !== 4 * 1024 * 1024) throw new Error('SNAPSHOT_AUTH_REQUIRED');
      return this.#snapshot();
    }
  }
`;

async function setup() {
  const mf = new Miniflare({
    compatibilityDate: '2026-07-13',
    modules: [{ type: 'ESModule', path: 'main.mjs', contents: `
      import { DurableObject } from 'cloudflare:workers';
      export class Parent extends DurableObject {
        facetGets = 0;
        factoryCalls = 0;
        workerLoads = 0;
        counters() {
          return { facetGets: this.facetGets, factoryCalls: this.factoryCalls, workerLoads: this.workerLoads, facetKey: 'main', bundleKey: ${JSON.stringify(bundleKey)} };
        }
        withMainFacet(run) {
          this.facetGets++;
          const facet = this.ctx.facets.get('main', () => {
            this.factoryCalls++;
            const worker = this.env.LOADER.get(${JSON.stringify(bundleKey)}, () => {
              this.workerLoads++;
              return {
                compatibilityDate: '2026-07-13',
                mainModule: 'customer.mjs',
                modules: { 'customer.mjs': { js: ${JSON.stringify(facetSource)} } },
                globalOutbound: null,
              };
            });
            return { class: worker.getDurableObjectClass('Customer') };
          });
          return run(facet);
        }
        async normalRequest() {
          const value = await this.withMainFacet((facet) => facet.normalRequest());
          return { ok: true, value, counters: this.counters() };
        }
        async observe() {
          const value = await this.withMainFacet((facet) => facet.__chiridionReadOnlySnapshot(${JSON.stringify(capability)}, 4 * 1024 * 1024));
          return { ok: true, value, counters: this.counters() };
        }
      }
      export default { async fetch(request, env) {
        const url = new URL(request.url);
        const parent = env.PARENT.getByName('fixture');
        try {
          const result = url.pathname === '/normal' ? await parent.normalRequest() : await parent.observe();
          return Response.json(result);
        } catch (error) {
          return Response.json({ ok: false, stage: 'invoke-' + url.pathname.slice(1), error: error.message, counters: await parent.counters() }, { status: 409 });
        }
      } };
    ` }],
    durableObjects: { PARENT: { className: 'Parent', useSQLite: true, unsafePreventEviction: false } },
    workerLoaders: { LOADER: {} },
  });
  instances.push(mf);
  return async (path: 'normal' | 'observe') => {
    const response = await mf.dispatchFetch(`https://synthetic.invalid/${path}`);
    const result = await response.json() as {
      ok: boolean;
      stage?: string;
      error?: string;
      value?: { constructions: number; items: Array<{ value: string }> };
      counters: { facetGets: number; factoryCalls: number; workerLoads: number; facetKey: string; bundleKey: string };
    };
    return { status: response.status, ...result };
  };
}

const expectedValue = { constructions: 1, items: [{ value: 'first' }, { value: 'second' }] };

describe('destination observer through the normal facet factory in real workerd', () => {
  it('starts a cold destination exactly once and the next normal request succeeds', async () => {
    const call = await setup();
    expect(await call('observe')).toEqual({ status: 200, ok: true, value: expectedValue,
      counters: { facetGets: 1, factoryCalls: 1, workerLoads: 1, facetKey: 'main', bundleKey } });
    expect(await call('normal')).toEqual({ status: 200, ok: true, value: expectedValue,
      counters: { facetGets: 2, factoryCalls: 1, workerLoads: 1, facetKey: 'main', bundleKey } });
  });

  it('reads a warm destination through the reserved RPC without reconstructing it', async () => {
    const call = await setup();
    expect((await call('normal')).value).toEqual(expectedValue);
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await call('observe')).toEqual({ status: 200, ok: true, value: expectedValue,
        counters: { facetGets: attempt + 2, factoryCalls: 1, workerLoads: 1, facetKey: 'main', bundleKey } });
    }
  });
});
