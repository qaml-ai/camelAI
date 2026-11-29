/**
 * Pure (runtime-agnostic) validation and prefix helpers for app virtual R2 buckets.
 * Kept separate from `r2-virtual-bucket.ts` so Node/Vitest modules (e.g. migration
 * tests) can import them without pulling in `cloudflare:workers`.
 */

export const APP_R2_KEY_PREFIX = 'user-data';

const APP_R2_BUCKET_NAME_RE = /^[A-Za-z0-9._-]+$/;
const APP_R2_BUCKET_NAME_MAX_LENGTH = 128;

/**
 * Validates an app virtual R2 bucket name as a single safe path segment
 * (no slashes, backslashes, NULs, `.`, or `..` traversal sequences).
 */
export function isValidAppR2BucketName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= APP_R2_BUCKET_NAME_MAX_LENGTH &&
    name !== '.' &&
    !name.includes('..') &&
    APP_R2_BUCKET_NAME_RE.test(name)
  );
}

/**
 * Deduplicates, sorts, and filters a list of candidate R2 bucket names to only
 * valid single-segment bucket names safe to mount under `/r2/<bucket>`.
 */
export function sanitizeAllowedR2Buckets(buckets: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(buckets)) return [];
  const unique = new Set<string>();
  for (const entry of buckets) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (isValidAppR2BucketName(trimmed)) {
      unique.add(trimmed);
    }
  }
  return Array.from(unique).sort();
}

/** Workspace-scoped R2 prefix shared by R2VirtualBucket and app R2 bucket mounts. */
export function appR2WorkspacePrefix(workspaceId: string): string {
  return `${APP_R2_KEY_PREFIX}/${workspaceId}`;
}

/** Per-bucket R2 prefix (`user-data/<workspaceId>/<bucketName>`) for isolated app `/r2/<bucket>` mounts. */
export function appR2BucketPrefix(workspaceId: string, bucketName: string): string {
  if (!isValidAppR2BucketName(bucketName)) {
    throw new Error(`Invalid app R2 bucket name: ${bucketName}`);
  }
  return `${appR2WorkspacePrefix(workspaceId)}/${bucketName}`;
}
