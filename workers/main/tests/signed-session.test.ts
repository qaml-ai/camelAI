import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createSignedSession,
  parseSignedSession,
  createSignedOAuthState,
  parseSignedOAuthState,
  createSignedEnterpriseSsoState,
  parseSignedEnterpriseSsoState,
  createSignedEnterpriseSsoLink,
  parseSignedEnterpriseSsoLink,
  type SignedSessionData,
  type SignedOAuthStateData,
  type SignedEnterpriseSsoStateData,
  type SignedEnterpriseSsoLinkData,
} from '../src/signed-session';

const TEST_SECRET = 'test-signing-secret-for-unit-tests';

/** Mint a pre-migration token whose HMAC covers only raw JSON without prefix. */
async function createLegacyUnprefixedToken(
  secret: string,
  prefix: string,
  payload: object,
): Promise<string> {
  const encoder = new TextEncoder();
  const payloadBytes = encoder.encode(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, payloadBytes));
  const b64url = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');
  return `${prefix}${b64url(payloadBytes)}.${b64url(sig)}`;
}

describe('Signed Session', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('round-trips session data', async () => {
    const data: SignedSessionData = {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: 'ws-789',
      created_at: Date.now(),
      user_name: 'Test User',
      user_email: 'test@example.com',
    };

    const token = await createSignedSession(TEST_SECRET, data);
    expect(token.startsWith('ss_')).toBe(true);

    const parsed = await parseSignedSession(TEST_SECRET, token);
    expect(parsed).not.toBeNull();
    expect(parsed!.user_id).toBe('user-123');
    expect(parsed!.org_id).toBe('org-456');
    expect(parsed!.workspace_id).toBe('ws-789');
    expect(parsed!.user_name).toBe('Test User');
    expect(parsed!.user_email).toBe('test@example.com');
  });

  it('handles null workspace_id', async () => {
    const data: SignedSessionData = {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: null,
      created_at: Date.now(),
    };

    const token = await createSignedSession(TEST_SECRET, data);
    const parsed = await parseSignedSession(TEST_SECRET, token);
    expect(parsed).not.toBeNull();
    expect(parsed!.workspace_id).toBeNull();
  });

  it('rejects tampered tokens', async () => {
    const data: SignedSessionData = {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: null,
      created_at: Date.now(),
    };

    const token = await createSignedSession(TEST_SECRET, data);
    // Flip a character in the payload
    const tampered = token.slice(0, 5) + 'X' + token.slice(6);
    const parsed = await parseSignedSession(TEST_SECRET, tampered);
    expect(parsed).toBeNull();
  });

  it('rejects wrong secret', async () => {
    const data: SignedSessionData = {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: null,
      created_at: Date.now(),
    };

    const token = await createSignedSession(TEST_SECRET, data);
    const parsed = await parseSignedSession('wrong-secret', token);
    expect(parsed).toBeNull();
  });

  it('rejects expired sessions (30+ days)', async () => {
    const data: SignedSessionData = {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: null,
      created_at: Date.now() - 31 * 24 * 60 * 60 * 1000,
    };

    const token = await createSignedSession(TEST_SECRET, data);
    const parsed = await parseSignedSession(TEST_SECRET, token);
    expect(parsed).toBeNull();
  });

  it('accepts sessions within 30 days', async () => {
    const data: SignedSessionData = {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: null,
      created_at: Date.now() - 29 * 24 * 60 * 60 * 1000,
    };

    const token = await createSignedSession(TEST_SECRET, data);
    const parsed = await parseSignedSession(TEST_SECRET, token);
    expect(parsed).not.toBeNull();
  });

  it('rejects wrong prefix', async () => {
    const data: SignedSessionData = {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: null,
      created_at: Date.now(),
    };

    const token = await createSignedSession(TEST_SECRET, data);
    // Replace ss_ with os_
    const wrongPrefix = 'os_' + token.slice(3);
    const parsed = await parseSignedSession(TEST_SECRET, wrongPrefix);
    expect(parsed).toBeNull();
  });

  it('rejects malformed tokens', async () => {
    expect(await parseSignedSession(TEST_SECRET, '')).toBeNull();
    expect(await parseSignedSession(TEST_SECRET, 'ss_')).toBeNull();
    expect(await parseSignedSession(TEST_SECRET, 'ss_nodot')).toBeNull();
    expect(await parseSignedSession(TEST_SECRET, 'random-string')).toBeNull();
  });
});

describe('Signed OAuth State', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('round-trips OAuth state data', async () => {
    const data: SignedOAuthStateData = {
      provider: 'google',
      redirect_url: '/chat',
      nonce: 'test-nonce-123',
      created_at: Date.now(),
    };

    const token = await createSignedOAuthState(TEST_SECRET, data);
    expect(token.startsWith('os_')).toBe(true);

    const parsed = await parseSignedOAuthState(TEST_SECRET, token);
    expect(parsed).not.toBeNull();
    expect(parsed!.provider).toBe('google');
    expect(parsed!.redirect_url).toBe('/chat');
    expect(parsed!.nonce).toBe('test-nonce-123');
  });

  it('rejects expired OAuth state (5+ minutes)', async () => {
    const data: SignedOAuthStateData = {
      provider: 'google',
      redirect_url: '/',
      nonce: 'test-nonce',
      created_at: Date.now() - 6 * 60 * 1000,
    };

    const token = await createSignedOAuthState(TEST_SECRET, data);
    const parsed = await parseSignedOAuthState(TEST_SECRET, token);
    expect(parsed).toBeNull();
  });

  it('accepts OAuth state within 5 minutes', async () => {
    const data: SignedOAuthStateData = {
      provider: 'github',
      redirect_url: '/',
      nonce: 'test-nonce',
      created_at: Date.now() - 4 * 60 * 1000,
    };

    const token = await createSignedOAuthState(TEST_SECRET, data);
    const parsed = await parseSignedOAuthState(TEST_SECRET, token);
    expect(parsed).not.toBeNull();
    expect(parsed!.provider).toBe('github');
  });

  it('rejects tampered OAuth state', async () => {
    const data: SignedOAuthStateData = {
      provider: 'google',
      redirect_url: '/',
      nonce: 'test-nonce',
      created_at: Date.now(),
    };

    const token = await createSignedOAuthState(TEST_SECRET, data);
    const tampered = token.slice(0, 5) + 'X' + token.slice(6);
    const parsed = await parseSignedOAuthState(TEST_SECRET, tampered);
    expect(parsed).toBeNull();
  });

  it('session tokens cannot be parsed as OAuth state', async () => {
    const sessionData: SignedSessionData = {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: null,
      created_at: Date.now(),
    };

    const sessionToken = await createSignedSession(TEST_SECRET, sessionData);
    const parsed = await parseSignedOAuthState(TEST_SECRET, sessionToken);
    expect(parsed).toBeNull();
  });
});

describe('Signed token domain separation (prefix substitution)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects swapping el_ prefix to ss_ on newly signed enterprise SSO link tokens', async () => {
    const linkData: SignedEnterpriseSsoLinkData = {
      org_id: 'org-456',
      user_id: 'user-123',
      created_at: Date.now(),
    };
    const linkToken = await createSignedEnterpriseSsoLink(TEST_SECRET, linkData);
    expect(linkToken.startsWith('el_')).toBe(true);
    expect(await parseSignedEnterpriseSsoLink(TEST_SECRET, linkToken)).toEqual(linkData);

    const forgedSession = `ss_${linkToken.slice(3)}`;
    expect(await parseSignedSession(TEST_SECRET, forgedSession)).toBeNull();
  });

  it('rejects swapping ss_ prefix to el_ on newly signed session tokens', async () => {
    const sessionData: SignedSessionData = {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: 'ws-789',
      created_at: Date.now(),
    };
    const sessionToken = await createSignedSession(TEST_SECRET, sessionData);

    const forgedLink = `el_${sessionToken.slice(3)}`;
    expect(await parseSignedEnterpriseSsoLink(TEST_SECRET, forgedLink)).toBeNull();
  });

  it('rejects swapping prefixes across os_, es_, el_, and ss_ tokens', async () => {
    const oauthToken = await createSignedOAuthState(TEST_SECRET, {
      provider: 'google',
      redirect_url: '/chat',
      nonce: 'n1',
      created_at: Date.now(),
    });
    const esData: SignedEnterpriseSsoStateData = {
      org_id: 'org-456',
      transaction_id: 'tx-1',
      connection_id: 'conn-1',
      config_version: 1,
      created_at: Date.now(),
    };
    const esToken = await createSignedEnterpriseSsoState(TEST_SECRET, esData);
    expect(await parseSignedEnterpriseSsoState(TEST_SECRET, esToken)).toEqual(esData);

    expect(await parseSignedSession(TEST_SECRET, `ss_${oauthToken.slice(3)}`)).toBeNull();
    expect(await parseSignedSession(TEST_SECRET, `ss_${esToken.slice(3)}`)).toBeNull();
    expect(await parseSignedOAuthState(TEST_SECRET, `os_${esToken.slice(3)}`)).toBeNull();
    expect(await parseSignedEnterpriseSsoState(TEST_SECRET, `es_${oauthToken.slice(3)}`)).toBeNull();
  });

  it('maintains zero-downtime compatibility for legacy unprefixed ss_ cookies with workspace_id', async () => {
    const withWorkspace: SignedSessionData = {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: 'ws-789',
      created_at: Date.now(),
    };
    const legacyWithWs = await createLegacyUnprefixedToken(TEST_SECRET, 'ss_', withWorkspace);
    expect(await parseSignedSession(TEST_SECRET, legacyWithWs)).toEqual(withWorkspace);

    const withNullWorkspace: SignedSessionData = {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: null,
      created_at: Date.now(),
    };
    const legacyWithNullWs = await createLegacyUnprefixedToken(TEST_SECRET, 'ss_', withNullWorkspace);
    expect(await parseSignedSession(TEST_SECRET, legacyWithNullWs)).toEqual(withNullWorkspace);
  });

  it('rejects legacy unprefixed el_ token swapped to ss_ (missing workspace_id) and rejects legacy non-ss_ tokens', async () => {
    const legacyLink = await createLegacyUnprefixedToken(TEST_SECRET, 'el_', {
      org_id: 'org-456',
      user_id: 'user-123',
      created_at: Date.now(),
    });
    // Legacy el_ itself is rejected immediately
    expect(await parseSignedEnterpriseSsoLink(TEST_SECRET, legacyLink)).toBeNull();
    // Swapping legacy el_ -> ss_ must also fail because payload lacks workspace_id
    expect(await parseSignedSession(TEST_SECRET, `ss_${legacyLink.slice(3)}`)).toBeNull();

    // Legacy ss_ swapped to el_, os_, or es_ is rejected immediately
    const legacySession = await createLegacyUnprefixedToken(TEST_SECRET, 'ss_', {
      user_id: 'user-123',
      org_id: 'org-456',
      workspace_id: 'ws-789',
      created_at: Date.now(),
    });
    expect(await parseSignedEnterpriseSsoLink(TEST_SECRET, `el_${legacySession.slice(3)}`)).toBeNull();
    expect(await parseSignedOAuthState(TEST_SECRET, `os_${legacySession.slice(3)}`)).toBeNull();
    expect(await parseSignedEnterpriseSsoState(TEST_SECRET, `es_${legacySession.slice(3)}`)).toBeNull();
  });
});
