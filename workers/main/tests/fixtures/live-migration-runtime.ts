/** Synthetic tenant only. Shared by the worker tests and the opt-in throughput benchmark. */
export const LIVE_MIGRATION_CUSTOMER_SOURCE = `
import { DurableObject } from 'cloudflare:workers';

export class Store extends DurableObject {
  marker = 'customer-instance';
  constructor(ctx, env) {
    super(ctx, env);
    this.initialize();
  }
  initialize() { this.initialized = 'constructor-method'; }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/exec') {
      const body = await request.json();
      let result;
      const collected = [];
      this.ctx.storage.transactionSync(() => {
        for (const statement of body.statements) {
          result = this.ctx.storage.sql.exec(statement.sql, ...(statement.params || [])).toArray();
          if (body.collectResults) collected.push(...result);
        }
      });
      return Response.json(body.collectResults ? collected : result || []);
    }
    if (path === '/seed') {
      const { count, width = 256 } = await request.json();
      const start = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, value TEXT NOT NULL, payload BLOB)');
        for (let i = 1; i <= count; i++) {
          this.ctx.storage.sql.exec('INSERT INTO items VALUES (?, ?, ?)', i, 'synthetic-' + i, new Uint8Array(width).fill(i % 251));
        }
      });
      return Response.json({ count, elapsedMs: Date.now() - start, databaseSize: this.ctx.storage.sql.databaseSize });
    }
    if (path === '/kv') {
      const { key, value } = await request.json();
      this.ctx.storage.kv.put(key, value);
      return Response.json({ ok: true });
    }
    if (path === '/legacy-kv') {
      const { key, value, remove } = await request.json();
      if (remove) await this.ctx.storage.delete(key);
      else await this.ctx.storage.put(key, value);
      return Response.json({ok:true});
    }
    if (path === '/kv-special') {
      this.ctx.storage.kv.put('state', { __t: 'date', ms: 1, nested: undefined, list: [undefined] });
      return Response.json({ ok: true });
    }
    if (path === '/kv-types') {
      this.ctx.storage.kv.put('types', {buffer:new Uint8Array([1,2]).buffer,view:new Uint8Array([3,4]),nan:NaN,infinity:Infinity,negativeZero:-0});
      return Response.json({ok:true});
    }
    return new Response(this.marker + ':' + request.method + ':' + path, {status: 201, headers: {'x-customer': 'preserved'}});
  }
  rpc(value) { return { value, marker: this.marker, initialized: this.initialized }; }
  async alarm() {
    const n = this.ctx.storage.kv.get('alarm-count') || 0;
    this.ctx.storage.kv.put('alarm-count', n + 1);
    return n + 1;
  }
  async testAlarm() { return this.alarm(); }
  webSocketMessage(_socket, message) { return 'customer-ws:' + message; }
  testWebSocket(message) { return this.webSocketMessage(null, message); }
}

export default {
  marker: 'customer-default',
  fetch(request, env, ctx) {
    return Response.json({marker: this.marker, path: new URL(request.url).pathname, env: env.TEST_MARKER, hasContext: Boolean(ctx.waitUntil)});
  },
};
`;
