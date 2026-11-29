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

  it('preserves a legacy bare physical owner when the canonical name is claimed', () => {
    const { storage, put } = storageFixture();
    const route = claimHexRoute(storage, { hexId: HEX, name: 'global-reset-20261123', existingNamedState: true });
    expect(route).toEqual({
      objectId: 'global-reset-20261123', claimedName: 'name:global-reset-20261123', served: true,
    });
    put.mockClear();
    expect(claimHexRoute(storage, { hexId: HEX, name: 'name:global-reset-20261123' })).toEqual(route);
    expect(claimHexRoute(storage, { hexId: HEX, name: 'global-reset-20261123', existingNamedState: true })).toEqual(route);
    expect(markHexRouteServed(storage, 'global-reset-20261123')).toEqual(route);
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    { owner: 'global-reset-20261123', claimant: 'name:global-reset-20261123' },
    { owner: 'name:global-reset-20261123', claimant: 'global-reset-20261123' },
  ])('rejects state in a second physical facet for equivalent names ($owner)', ({ owner, claimant }) => {
    const { storage, put } = storageFixture();
    const route = claimHexRoute(storage, { hexId: HEX, name: owner, existingNamedState: true });
    put.mockClear();
    expect(() => claimHexRoute(storage, { hexId: HEX, name: claimant, existingNamedState: true }))
      .toThrow('different named state');
    expect(getHexRoute(storage)).toEqual(route);
    expect(put).not.toHaveBeenCalled();
  });

  it('treats bare and canonical names as the same name for an existing hex destination', () => {
    const { storage } = storageFixture();
    claimHexRoute(storage, { hexId: HEX });
    expect(claimHexRoute(storage, { hexId: HEX, name: 'room' })).toEqual({ objectId: HEX, claimedName: 'name:room' });
    expect(claimHexRoute(storage, { hexId: HEX, name: 'name:room' })).toEqual({ objectId: HEX, claimedName: 'name:room' });
    expect(() => claimHexRoute(storage, { hexId: HEX, name: 'other' })).toThrow('another name');
  });

  it('reads prior canonical records and legacy bare records without rewriting either', () => {
    const { storage, values, put } = storageFixture();
    values.set(HEX_ROUTE_KEY, { objectId: 'name:room', claimedName: 'name:room', served: true });
    expect(getHexRoute(storage)).toEqual({ objectId: 'name:room', claimedName: 'name:room', served: true });
    values.set(HEX_ROUTE_KEY, { objectId: 'room', claimedName: 'room', served: true });
    expect(getHexRoute(storage)).toEqual({ objectId: 'room', claimedName: 'name:room', served: true });
    expect(put).not.toHaveBeenCalled();
    expect(values.get(HEX_ROUTE_KEY)).toEqual({ objectId: 'room', claimedName: 'room', served: true });
  });

  it('fails closed on corrupt routing records and invalid claim inputs', () => {
    const { storage, values } = storageFixture();
    expect(() => claimHexRoute(storage, { hexId: 'not-hex' })).toThrow('lowercase WfP hex id');
    expect(() => claimHexRoute(storage, { hexId: HEX, name: HEX })).toThrow('named identity');
    expect(() => claimHexRoute(storage, { hexId: HEX, name: HEX.toUpperCase() })).toThrow('named identity');
    expect(() => claimHexRoute(storage, { hexId: HEX, name: 'unique:room' })).toThrow('named identity');
    expect(() => claimHexRoute(storage, { hexId: HEX, existingNamedState: true })).toThrow('requires a name');
    values.set(HEX_ROUTE_KEY, { objectId: 'name:room' });
    expect(() => getHexRoute(storage)).toThrow('Invalid durable');
    expect(() => markHexRouteServed(storage, 'name:room')).toThrow('Invalid durable');
  });
});
