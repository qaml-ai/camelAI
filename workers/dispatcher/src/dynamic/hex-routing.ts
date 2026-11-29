/**
 * Durable routing for one legacy WfP hex id. These helpers must run on that hex
 * id's supervisor. Every read/claim/write is synchronous: no request can observe
 * half a claim, and the route never depends on the eventually consistent KV alias.
 */
export const HEX_ROUTE_KEY = '__chiridion_meta:hex_route';

export interface HexRoute {
  /** The supervisor whose existing `main` facet owns the instance. */
  objectId: string;
  /** At most one name may adopt a legacy id, even when the facet stays at hex. */
  claimedName?: string;
  /** Tenant work has been admitted to this destination; it can no longer move. */
  served?: boolean;
}

/** A small structural interface also usable by tests without a Workers runtime. */
export interface HexRouteStorage {
  get<T>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
}

const HEX_ID = /^[0-9a-f]{64}$/;

function assertName(name: string): void {
  // Empty names and names containing whitespace are valid idFromName inputs.
  if (!name.startsWith('name:')) throw new Error('Legacy route claim requires a name: identity');
}

export function getHexRoute(storage: HexRouteStorage): HexRoute | undefined {
  const route = storage.get<HexRoute>(HEX_ROUTE_KEY);
  if (route === undefined) return undefined;
  if (
    !route || typeof route.objectId !== 'string' ||
    (!HEX_ID.test(route.objectId) && !route.objectId.startsWith('name:')) ||
    (route.claimedName !== undefined && (
      typeof route.claimedName !== 'string' || !route.claimedName.startsWith('name:')
    )) ||
    (route.objectId.startsWith('name:') && route.claimedName !== route.objectId) ||
    (route.served !== undefined && typeof route.served !== 'boolean')
  ) throw new Error('Invalid durable legacy hex route');
  return route;
}

export function claimHexRoute(
  storage: HexRouteStorage,
  input: { hexId: string; name?: string; existingNamedState?: boolean },
): HexRoute {
  if (!HEX_ID.test(input.hexId)) throw new Error('Legacy route requires a lowercase WfP hex id');
  if (input.name !== undefined) assertName(input.name);
  if (input.existingNamedState && input.name === undefined) {
    throw new Error('Existing named state requires a name claim');
  }

  const existing = getHexRoute(storage);
  if (!existing) {
    const route: HexRoute = input.name === undefined
      ? { objectId: input.hexId }
      : {
          objectId: input.name,
          claimedName: input.name,
          ...(input.existingNamedState ? { served: true } : {}),
        };
    storage.put(HEX_ROUTE_KEY, route);
    return route;
  }
  if (HEX_ID.test(existing.objectId) && existing.objectId !== input.hexId) {
    throw new Error('Legacy route belongs to a different WfP hex id');
  }
  if (input.name === undefined) return existing;
  if (existing.claimedName !== undefined && existing.claimedName !== input.name) {
    throw new Error('WfP hex id has already been adopted by another name');
  }

  let objectId = existing.objectId;
  if (input.existingNamedState && objectId !== input.name) {
    if (existing.served) {
      throw new Error('Cannot replace an active hex destination with existing named state');
    }
    // A named facet that predates hex coordination is authoritative. An unused
    // background copy may be abandoned, but a destination that served cannot be.
    objectId = input.name;
  }
  const route: HexRoute = {
    ...existing,
    objectId,
    claimedName: input.name,
    ...(input.existingNamedState ? { served: true } : {}),
  };
  if (
    route.objectId !== existing.objectId || route.claimedName !== existing.claimedName ||
    route.served !== existing.served
  ) storage.put(HEX_ROUTE_KEY, route);
  return route;
}

/** The expected destination fences a request that raced an authoritative claim. */
export function markHexRouteServed(storage: HexRouteStorage, objectId: string): HexRoute {
  const route = getHexRoute(storage);
  if (!route || route.objectId !== objectId) throw new Error('Legacy route destination changed before tenant work');
  if (route.served) return route;
  const served = { ...route, served: true };
  storage.put(HEX_ROUTE_KEY, served);
  return served;
}
