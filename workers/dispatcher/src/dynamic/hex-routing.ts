/**
 * Durable routing for one legacy WfP hex id. These helpers must run on that hex
 * id's supervisor. Every read/claim/write is synchronous: no request can observe
 * half a claim, and the route never depends on the eventually consistent KV alias.
 */
export const HEX_ROUTE_KEY = '__chiridion_meta:hex_route';

export interface HexRoute {
  /** The supervisor whose existing `main` facet owns the instance. */
  objectId: string;
  /** Canonical name: identity; the physical owner may use an older bare name. */
  claimedName?: string;
  /** Tenant work has been admitted to this destination; it can no longer move. */
  served?: boolean;
  revision?: number;
  /** Retained physical copies and metadata for operator review; never tenant rows. */
  conflict?: {
    winnerId: string;
    retainedIds: string[];
    reason: string;
    requiresReview: boolean;
    uncertainty: string[];
    explicitOverride: boolean;
    resolvedAt: number;
    candidates: import('./legacy-conflict').LegacyConflictCandidate[];
  };
}

/** A small structural interface also usable by tests without a Workers runtime. */
export interface HexRouteStorage {
  get<T>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
}

const HEX_ID = /^[0-9a-f]{64}$/;
const HEX_ID_ANY_CASE = /^[0-9a-f]{64}$/i;

export function canonicalLegacyName(name: string): string {
  // Empty names and names containing whitespace are valid idFromName inputs.
  if (name.startsWith('name:')) return name;
  // Older operator imports accepted bare names and used them as the physical
  // supervisor key. Normalize only the logical name, never that storage key.
  if (!name || HEX_ID_ANY_CASE.test(name) || name.startsWith('unique:')) {
    throw new Error('Legacy route claim requires a named identity');
  }
  return `name:${name}`;
}

/**
 * Derive the legacy bare-name supervisor objectId for a canonical `name:<bare>`
 * identity, rejecting empty names and identities that would collide with hex,
 * named, or unique-id supervisors.
 */
export function legacyBareCandidate(canonical: string): string | undefined {
  if (!canonical.startsWith('name:')) return undefined;
  const bare = canonical.slice(5);
  if (!bare || HEX_ID_ANY_CASE.test(bare) || bare.startsWith('name:') || bare.startsWith('unique:')) {
    return undefined;
  }
  return bare;
}

export function getHexRoute(storage: HexRouteStorage): HexRoute | undefined {
  const route = storage.get<HexRoute>(HEX_ROUTE_KEY);
  if (route === undefined) return undefined;
  try {
    if (!route || typeof route.objectId !== 'string' ||
        (route.claimedName !== undefined && typeof route.claimedName !== 'string') ||
        (route.served !== undefined && typeof route.served !== 'boolean')) throw new Error();
    const ownerName = HEX_ID.test(route.objectId) ? undefined : canonicalLegacyName(route.objectId);
    const claimedName = route.claimedName === undefined ? undefined : canonicalLegacyName(route.claimedName);
    if (ownerName !== undefined && claimedName !== ownerName) throw new Error();
    // Status reads remain read-only, including for any older bare-name record.
    return claimedName === route.claimedName ? route : { ...route, claimedName };
  } catch {
    throw new Error('Invalid durable legacy hex route');
  }
}

export function claimHexRoute(
  storage: HexRouteStorage,
  input: { hexId: string; name?: string; existingNamedState?: boolean },
): HexRoute {
  if (!HEX_ID.test(input.hexId)) throw new Error('Legacy route requires a lowercase WfP hex id');
  const claimedName = input.name === undefined ? undefined : canonicalLegacyName(input.name);
  if (input.existingNamedState && input.name === undefined) {
    throw new Error('Existing named state requires a name claim');
  }

  const existing = getHexRoute(storage);
  if (!existing) {
    const route: HexRoute = input.name === undefined
      ? { objectId: input.hexId }
      : {
          objectId: input.name,
          claimedName,
          ...(input.existingNamedState ? { served: true } : {}),
        };
    storage.put(HEX_ROUTE_KEY, route);
    return route;
  }
  if (HEX_ID.test(existing.objectId) && existing.objectId !== input.hexId) {
    throw new Error('Legacy route belongs to a different WfP hex id');
  }
  if (input.name === undefined) return existing;
  if (existing.claimedName !== undefined && existing.claimedName !== claimedName) {
    throw new Error('WfP hex id has already been adopted by another name');
  }

  let objectId = existing.objectId;
  if (input.existingNamedState && objectId !== input.name && !HEX_ID.test(objectId)) {
    // Equivalent logical names can still identify distinct physical facets.
    // If both already hold state, choosing either would discard the other's writes.
    throw new Error('Cannot replace an existing named destination with different named state');
  }
  if (input.existingNamedState && objectId !== input.name && HEX_ID.test(objectId)) {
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
    claimedName,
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
