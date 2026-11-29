import { describe, expect, it, vi } from 'vitest';
import {
  claimHexRoute,
  getHexRoute,
  HEX_ROUTE_KEY,
  markHexRouteServed,
  type HexRouteStorage,
} from '../workers/dispatcher/src/dynamic/hex-routing';

const HEX = 'a'.repeat(64);

function storageFixture() {
  const values = new Map<string, unknown>();
  const put = vi.fn(<T>(key: string, value: T) => { values.set(key, structuredClone(value)); });
  const storage: HexRouteStorage = {
    get: <T>(key: string) => structuredClone(values.get(key)) as T | undefined,
    put,
  };
  return { storage, put, values };
}

describe('durable legacy hex ownership', () => {
  it('adopts a background destination by name without moving its facet identity', () => {
    const { storage, put } = storageFixture();
    expect(claimHexRoute(storage, { hexId: HEX })).toEqual({ objectId: HEX });
    expect(claimHexRoute(storage, { hexId: HEX, name: 'name:room' })).toEqual({ objectId: HEX, claimedName: 'name:room' });
    put.mockClear();
    expect(claimHexRoute(storage, { hexId: HEX, name: 'name:room' })).toEqual(getHexRoute(storage));
    expect(claimHexRoute(storage, { hexId: HEX })).toEqual(getHexRoute(storage));
    expect(put).not.toHaveBeenCalled();
  });

  it('keeps a name-first destination when the background importer arrives', () => {
    const { storage } = storageFixture();
    claimHexRoute(storage, { hexId: HEX, name: 'name:room' });
    expect(claimHexRoute(storage, { hexId: HEX })).toEqual({ objectId: 'name:room', claimedName: 'name:room' });
  });

  it('rejects a second name for the same hex without changing the route', () => {
    const { storage, put } = storageFixture();
    const route = claimHexRoute(storage, { hexId: HEX, name: 'name:first' });
    put.mockClear();
    expect(() => claimHexRoute(storage, { hexId: HEX, name: 'name:second', existingNamedState: true })).toThrow('another name');
    expect(getHexRoute(storage)).toEqual(route);
    expect(put).not.toHaveBeenCalled();
  });

  it('preserves an existing named facet over an unused background copy', () => {
    const { storage } = storageFixture();
    claimHexRoute(storage, { hexId: HEX });
    expect(claimHexRoute(storage, { hexId: HEX, name: 'name:room', existingNamedState: true })).toEqual({
      objectId: 'name:room', claimedName: 'name:room', served: true,
    });
    expect(() => markHexRouteServed(storage, HEX)).toThrow('destination changed');
  });

  it('never replaces a hex destination after tenant work and retains that fence on a fresh read', () => {
    const { storage, put } = storageFixture();
    claimHexRoute(storage, { hexId: HEX });
    markHexRouteServed(storage, HEX);
    const route = claimHexRoute(storage, { hexId: HEX, name: 'name:room' });
    expect(route).toEqual({ objectId: HEX, claimedName: 'name:room', served: true });
    put.mockClear();
    expect(() => claimHexRoute(storage, { hexId: HEX, name: 'name:room', existingNamedState: true })).toThrow('active hex destination');
    expect(getHexRoute(storage)).toEqual(route);
    expect(put).not.toHaveBeenCalled();
  });

  it('accepts empty names and preserves name whitespace', () => {
    const one = storageFixture().storage;
    const two = storageFixture().storage;
    expect(claimHexRoute(one, { hexId: HEX, name: 'name:' }).claimedName).toBe('name:');
    expect(claimHexRoute(two, { hexId: HEX, name: 'name: room ' }).claimedName).toBe('name: room ');
  });

  it('fails closed on corrupt routing records and invalid claim inputs', () => {
    const { storage, values } = storageFixture();
    expect(() => claimHexRoute(storage, { hexId: 'not-hex' })).toThrow('lowercase WfP hex id');
    expect(() => claimHexRoute(storage, { hexId: HEX, name: 'room' })).toThrow('name: identity');
    expect(() => claimHexRoute(storage, { hexId: HEX, existingNamedState: true })).toThrow('requires a name');
    values.set(HEX_ROUTE_KEY, { objectId: 'name:room' });
    expect(() => getHexRoute(storage)).toThrow('Invalid durable');
    expect(() => markHexRouteServed(storage, 'name:room')).toThrow('Invalid durable');
  });
});
