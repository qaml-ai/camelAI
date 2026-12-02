/** Static DOs exercise workerd's native alarm scheduler, including re-delivery. */
export const NATIVE_ALARM_APP = 'synthetic-native-alarm--test';
export const NATIVE_ALARM_SECRET = 'synthetic-native-alarm-secret';
export const NATIVE_ALARM_AUTHORITY_SCOPE = '11111111-1111-4111-8111-111111111111';

export const NATIVE_ALARM_CUSTOMER_SOURCE = `
import {DurableObject} from 'cloudflare:workers';
export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, owner TEXT NOT NULL)');
  }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/arm') {
      const body = await request.json();
      this.ctx.storage.kv.put('limit', body.limit || 4);
      if (body.failAt) this.ctx.storage.kv.put('failAt', body.failAt);
      await this.ctx.storage.setAlarm(Date.now() + (body.delayMs || 20));
      return Response.json({ok:true});
    }
    if (path === '/state') return Response.json({
      count: this.ctx.storage.kv.get('count') || 0,
      running: this.ctx.storage.kv.get('running') || false,
      alarmMs: await this.ctx.storage.getAlarm(),
      events: this.ctx.storage.sql.exec('SELECT seq,owner FROM events ORDER BY seq').toArray(),
    });
    return new Response('native fixture', {status:404});
  }
  async alarm() {
    const count = this.ctx.storage.kv.get('count') || 0;
    this.ctx.storage.kv.put('running', true);
    // A real alarm remains in progress while a separate request asks to fence.
    await new Promise(resolve => setTimeout(resolve, 150));
    if (count + 1 === this.ctx.storage.kv.get('failAt') && !this.ctx.storage.kv.get('failureTaken')) {
      this.ctx.storage.kv.put('failureTaken', true);
      this.ctx.storage.kv.put('running', false);
      throw new Error('Synthetic native alarm failure for migration redelivery');
    }
    this.ctx.storage.sql.exec('INSERT INTO events(seq,owner) VALUES(?,?)', count + 1, this.env.ROLE);
    this.ctx.storage.kv.put('count', count + 1);
    this.ctx.storage.kv.put('running', false);
    if (count + 1 < (this.ctx.storage.kv.get('limit') || 4)) await this.ctx.storage.setAlarm(Date.now() + 80);
  }
}
export default {
  fetch(request, env) {
    const url = new URL(request.url), name = url.searchParams.get('object') || 'global';
    if (url.pathname.startsWith('/target/')) {
      url.pathname = url.pathname.slice('/target'.length);
      return env.NATIVE_TARGET.get(env.NATIVE_TARGET.idFromName(name)).fetch(new Request(url, request));
    }
    return env.STORE.get(env.STORE.idFromName(name)).fetch(request);
  },
};
`;

export const NATIVE_ALARM_TARGET_SOURCE = `
import {DurableObject} from 'cloudflare:workers';
import {Store} from './customer.js';
import {ChiridionLiveImporterDO} from './importer.js';
export class NativeTarget extends DurableObject {
  customer() { return this.instance ||= new Store(this.ctx, {...this.env, ROLE:'dynamic'}); }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/__live_import/')) return new ChiridionLiveImporterDO(this.ctx, this.env).fetch(request);
    if (path === '/activate') {
      const {alarmMs} = await request.json();
      this.ctx.storage.kv.put('__native_active', true);
      if (alarmMs !== null) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1, alarmMs));
      return Response.json({ok:true});
    }
    return this.customer().fetch(request);
  }
  async alarm() {
    if (!this.ctx.storage.kv.get('__native_active')) throw new Error('Native destination alarm preceded activation');
    return this.customer().alarm();
  }
}
`;
