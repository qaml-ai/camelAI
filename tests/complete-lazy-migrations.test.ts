import { describe, expect, it } from 'vitest';
import {
  canFlip,
  isImportDone,
  mapLimit,
  resolveInstance,
  scanBundleSource,
  type InstanceResolution,
} from '../scripts/complete-lazy-migrations';

const HEX = 'a'.repeat(64);
const noName = scanBundleSource('env.DO.get(env.DO.newUniqueId())');

describe('scanBundleSource', () => {
  it('detects static and dynamic idFromName', () => {
    const s = scanBundleSource(`ns.idFromName("room"); ns.getByName(userId); ns.idFromName('x')`);
    expect(s.usesIdFromName).toBe(true);
    expect(s.dynamicNames).toBe(true);
    expect(s.staticNames).toEqual(['name:room', 'name:x']);
  });
  it('reports no names for unique-id apps', () => {
    expect(noName).toEqual({ usesIdFromName: false, staticNames: [], dynamicNames: false });
  });
});

describe('resolveInstance', () => {
  it('prefers the alias target', () => {
    expect(resolveInstance(HEX, 'name:a', noName, new Map())).toEqual({ kind: 'aliased', objectId: 'name:a' });
  });
  it('uses hex only when the app never calls idFromName', () => {
    expect(resolveInstance(HEX, null, noName, new Map())).toEqual({ kind: 'hex', objectId: HEX });
  });
  it('refuses hex for apps with idFromName (would split-brain)', () => {
    const scan = scanBundleSource('ns.idFromName(id)');
    expect(resolveInstance(HEX, null, scan, new Map()).kind).toBe('unresolved');
  });
});

describe('canFlip', () => {
  const ok = { ok: true, status: 'migrated' };
  const hex: InstanceResolution = { kind: 'hex', objectId: HEX };
  it('never flips a dynamic app', () => {
    expect(canFlip({ runtimeMode: 'dynamic', instances: [] }).flip).toBe(false);
  });
  it('flips when all done, including zero instances', () => {
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [] }).flip).toBe(true);
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: hex, outcome: ok }] }).flip).toBe(true);
  });
  it('does not flip on unresolved, failed, in_progress or not-run instances', () => {
    const un: InstanceResolution = { kind: 'unresolved', reason: 'x' };
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: un }] }).flip).toBe(false);
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: hex, outcome: { ok: false, error: 'e' } }] }).flip).toBe(false);
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: hex, outcome: { ok: true, status: 'in_progress' } }] }).flip).toBe(false);
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: hex }] }).flip).toBe(false);
  });
  it('treats already_migrated and empty as done', () => {
    expect(isImportDone({ ok: true, status: 'already_migrated' })).toBe(true);
    expect(isImportDone({ ok: true, status: 'empty' })).toBe(true);
  });
});

describe('mapLimit', () => {
  it('bounds concurrency', async () => {
    let live = 0;
    let peak = 0;
    await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 5));
      live -= 1;
    });
    expect(peak).toBe(3);
  });
});

import { isExcludedApp } from '../scripts/complete-lazy-migrations';
describe('isExcludedApp', () => {
  it('excludes the held SECLOCK app, enterprise orgs and enterprise tier', () => {
    expect(isExcludedApp('freight-analyzer--gmie6a', {})).toBe(true);
    expect(isExcludedApp('x--gmie6a', {})).toBe(true);
    expect(isExcludedApp('x--zzzzzz', { quota_tier: 'enterprise' })).toBe(true);
    expect(isExcludedApp('x--zzzzzz', { quota_tier: 'pro' })).toBe(false);
  });
});
