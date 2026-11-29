import { describe, expect, it, vi } from 'vitest';
import { parseArgs, resolveConflict } from '../scripts/resolve-do-conflict';
import { legacyConflictSigningScope, parseLegacyConflictRequest } from '../workers/dispatcher/src/dynamic/legacy-conflict-protocol';
import { MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER, verifyMigrationSignature } from '../workers/dispatcher/src/dynamic/migration-protocol';

const hex = 'a'.repeat(64);
const required = ['--app', 'synthetic-app', '--class', 'Store', '--name', 'legacy-room'];

describe('DO conflict operator command', () => {
  it('defaults to read-only metadata inspection against staging', () => {
    expect(parseArgs(required)).toEqual({
      env: 'staging',
      request: { dispatchScriptName: 'synthetic-app', className: 'Store', name: 'legacy-room', apply: false },
    });
  });

  it('requires an inspected revision for an explicit apply', () => {
    expect(() => parseArgs([...required, '--apply'])).toThrow('expectedRevision');
    expect(() => parseArgs([...required, '--winner', hex])).toThrow('winner requires apply');
    expect(parseArgs([...required, '--env', 'prod', '--apply', '--expected-revision', 'revision-1', '--winner', hex]))
      .toMatchObject({ env: 'prod', request: { apply: true, expectedRevision: 'revision-1', winner: hex } });
  });

  it('rejects malformed flags and identity fields before doing I/O', () => {
    expect(() => parseArgs([...required, '--env', 'production'])).toThrow('--env');
    expect(() => parseArgs([...required, '--hex', 'invalid'])).toThrow('WfP hex');
    expect(() => parseArgs([...required, '--unknown', 'value'])).toThrow('Unknown');
    expect(() => parseArgs(['--app'])).toThrow('Missing value');
    expect(() => parseArgs([])).toThrow('Missing conflict field');
  });

  it('normalizes uppercase source hex and validates server apply fields', () => {
    expect(parseArgs([...required, '--hex', hex.toUpperCase()]).request.hexId).toBe(hex);
    expect(() => parseLegacyConflictRequest({ ...parseArgs(required).request, apply: 'true' })).toThrow('boolean');
    expect(() => parseLegacyConflictRequest({ ...parseArgs(required).request, apply: true })).toThrow('expectedRevision');
  });

  it('binds the signature to inspection versus apply, revision, and chosen owner', async () => {
    const options = parseArgs(required);
    const inspectScope = legacyConflictSigningScope(options.request);
    const applied = parseArgs([...required, '--apply', '--expected-revision', 'revision-1', '--winner', hex]);
    expect(legacyConflictSigningScope(applied.request)).not.toBe(inspectScope);
    expect(legacyConflictSigningScope({ ...applied.request, winner: 'legacy-room' }))
      .not.toBe(legacyConflictSigningScope(applied.request));
    expect(legacyConflictSigningScope({ ...options.request, hexId: hex })).not.toBe(inspectScope);
    const secret = 'synthetic-only-secret';
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(await verifyMigrationSignature(secret, inspectScope, headers.get(MIGRATION_SIG_HEADER), headers.get(MIGRATION_TS_HEADER))).toBe(true);
      expect(init?.body).toBe(JSON.stringify(options.request));
      expect(JSON.stringify(init)).not.toContain(secret);
      return Response.json({ ok: true, result: { revision: 'revision-1', candidates: [] } });
    });
    expect(await resolveConflict(options, secret, fetcher)).toEqual({ revision: 'revision-1', candidates: [] });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('uses the explicit application operation without implicit retries', async () => {
    const options = parseArgs([...required, '--apply', '--expected-revision', 'revision-1']);
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({ apply: true, expectedRevision: 'revision-1' });
      return Response.json({ ok: true, result: { resolved: true } });
    });
    expect(await resolveConflict(options, 'synthetic-secret', fetcher)).toEqual({ resolved: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('retains resolved-name and mismatched-source evidence from metadata inspection', async () => {
    const metadata = {
      revision: 'revision-1',
      discovery: { hexId: hex, source: 'wfp_name' },
      candidates: [
        { objectId: 'legacy-room', legacyHexId: 'b'.repeat(64), sourceHexMatches: false },
        { objectId: hex, legacyHexId: hex, sourceHexMatches: true },
      ],
    };
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ ok: true, result: metadata }));
    expect(await resolveConflict(parseArgs(required), 'synthetic-secret', fetcher)).toEqual(metadata);
  });

  it('refuses missing signing credentials and reports stale inspection without retrying apply', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ ok: false, error: 'Conflict metadata changed; inspect again' }, { status: 409 }));
    await expect(resolveConflict(parseArgs(required), '', fetcher)).rejects.toThrow('MIGRATION_HMAC_SECRET');
    expect(fetcher).not.toHaveBeenCalled();
    const apply = parseArgs([...required, '--apply', '--expected-revision', 'revision-1']);
    await expect(resolveConflict(apply, 'synthetic-secret', fetcher)).rejects.toThrow('HTTP 409');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
