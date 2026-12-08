import { describe, expect, it } from 'vitest';
import {
  parseAuthenticationResults,
  parseRawHeaderFields,
  parseSingleFromAddress,
  organizationalDomain,
  parseSenderAuthMode,
  parseTrustedAuthservIds,
  verifySenderAuthentication,
} from '../src/email-sender-auth';

function message(headers: string[]): ReturnType<typeof parseRawHeaderFields> {
  return parseRawHeaderFields(`${headers.join('\r\n')}\r\n\r\nbody\r\nFrom: injected@body.test\r\n`);
}

describe('parseRawHeaderFields', () => {
  it('keeps order and multiplicity, unfolds continuations and stops at the body', () => {
    const fields = message([
      'Authentication-Results: mx.cloudflare.net;',
      '\tdmarc=pass header.from=example.com',
      'Authentication-Results: other; dmarc=fail',
      'From: a@example.com',
    ]);
    expect(fields).toEqual([
      { name: 'authentication-results', value: 'mx.cloudflare.net; dmarc=pass header.from=example.com' },
      { name: 'authentication-results', value: 'other; dmarc=fail' },
      { name: 'from', value: 'a@example.com' },
    ]);
  });
});

describe('parseAuthenticationResults', () => {
  it('parses a Cloudflare header with comments', () => {
    const parsed = parseAuthenticationResults(
      'mx.cloudflare.net; dkim=pass header.d=example.com header.s=s1 header.b=AbC; ' +
        'dmarc=pass header.from=example.com policy.dmarc=reject; ' +
        'spf=pass (mx.cloudflare.net: domain of a@example.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=a@example.com',
    );
    expect(parsed?.authservId).toBe('mx.cloudflare.net');
    expect(parsed?.results.map((r) => [r.method, r.result])).toEqual([
      ['dkim', 'pass'],
      ['dmarc', 'pass'],
      ['spf', 'pass'],
    ]);
    expect(parsed?.results[2]?.properties['smtp.mailfrom']).toBe('a@example.com');
  });

  it('skips the ARC instance tag', () => {
    expect(parseAuthenticationResults('i=1; mx.cloudflare.net; dmarc=pass header.from=x.com')?.authservId)
      .toBe('mx.cloudflare.net');
  });
});

describe('parseSingleFromAddress', () => {
  it.each([
    ['a@example.com', 'a@example.com'],
    ['Alice <Alice@Example.com>', 'alice@example.com'],
    ['"victim@bank.test" <attacker@evil.test>', 'attacker@evil.test'],
    ['"x <victim@bank.test>" <attacker@evil.test>', 'attacker@evil.test'],
    ['(victim@bank.test) attacker@evil.test', 'attacker@evil.test'],
  ])('%s -> %s', (value, expected) => {
    expect(parseSingleFromAddress(value)?.address).toBe(expected);
  });

  it.each(['a@x.com, b@y.com', '<a@x.com> <b@y.com>', 'no-address', ''])('rejects %j', (value) => {
    expect(parseSingleFromAddress(value)).toBeNull();
  });
});

describe('verifySenderAuthentication', () => {
  const from = 'From: Member <member@example.com>';

  it.each([
    ['dmarc', 'Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.com'],
    ['dkim', 'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com; dmarc=none'],
    ['dkim', 'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com'],
    ['spf', 'Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=bounce@example.com'],
    ['dmarc', 'ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=pass header.from=example.com'],
  ])('accepts a From-aligned %s pass', (method, auth) => {
    expect(verifySenderAuthentication(message([auth, from]))).toMatchObject({
      ok: true,
      fromAddress: 'member@example.com',
      fromDomain: 'example.com',
      method,
    });
  });

  it('applies relaxed alignment in both directions', () => {
    expect(verifySenderAuthentication(message([
      'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com',
      'From: member@mail.example.com',
    ])).ok).toBe(true);
    expect(verifySenderAuthentication(message([
      'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=mail.example.com',
      'From: member@example.com',
    ])).ok).toBe(true);
    expect(verifySenderAuthentication(message([
      'Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=bounce@em.example.com',
      'From: member@example.com',
    ])).ok).toBe(true);
    // Same multi-label public suffix, different registrants: not aligned.
    expect(verifySenderAuthentication(message([
      'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=evil.co.uk',
      'From: member@bank.co.uk',
    ])).ok).toBe(false);
    expect(verifySenderAuthentication(message([
      'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=co.uk',
      'From: member@bank.co.uk',
    ])).ok).toBe(false);
  });

  it('uses the topmost TRUSTED results header, skipping upstream ones', () => {
    const verdict = verifySenderAuthentication(message([
      'ARC-Authentication-Results: i=1; mx.microsoft.com 1; dmarc=fail header.from=example.com',
      'Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.com',
      from,
    ]));
    expect(verdict).toMatchObject({
      ok: true,
      diagnostics: {
        topmostAuthHeader: 'arc-authentication-results',
        topmostAuthservId: 'mx.microsoft.com',
        trustedAuthHeader: 'authentication-results',
        trustedAuthHeaderIndex: 1,
        authservIds: ['mx.microsoft.com', 'mx.cloudflare.net'],
      },
    });
  });

  it.each([
    ['missing_authentication_results', [from]],
    ['untrusted_authserv_id', ['Authentication-Results: evil.test; dmarc=pass header.from=example.com', from]],
    ['not_aligned_pass', ['Authentication-Results: mx.cloudflare.net; dkim=pass header.d=evil.test; spf=pass smtp.mailfrom=x@evil.test; dmarc=fail header.from=example.com', from]],
    ['not_aligned_pass', ['Authentication-Results: mx.cloudflare.net; dkim=pass header.d=com', from]],
    ['not_aligned_pass', ['Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=evil.test', from]],
    ['not_aligned_pass', ['Authentication-Results: mx.cloudflare.net; spf=softfail smtp.mailfrom=member@example.com; dmarc=none', from]],
    ['missing_from', ['Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.com']],
    ['ambiguous_from', ['Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.com', from, 'From: other@example.com']],
  ] as const)('rejects with %s', (reason, headers) => {
    expect(verifySenderAuthentication(message([...headers]))).toMatchObject({ ok: false, reason });
  });

  it('only trusts the topmost results header', () => {
    expect(verifySenderAuthentication(message([
      'Authentication-Results: mx.cloudflare.net; dmarc=fail header.from=example.com',
      'Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=example.com',
      from,
    ]))).toMatchObject({ ok: false, reason: 'not_aligned_pass' });
  });

  it('honours a configured authserv-id list', () => {
    const headers = message(['Authentication-Results: relay.internal; dmarc=pass header.from=example.com', from]);
    expect(verifySenderAuthentication(headers).ok).toBe(false);
    expect(verifySenderAuthentication(headers, {
      trustedAuthservIds: parseTrustedAuthservIds(' relay.internal , mx.cloudflare.net'),
    }).ok).toBe(true);
    expect(parseTrustedAuthservIds('  ')).toBeUndefined();
  });
});

describe('organizationalDomain', () => {
  it.each([
    ['example.com', 'example.com'],
    ['mail.example.com', 'example.com'],
    ['a.b.example.com', 'example.com'],
    ['bank.co.uk', 'bank.co.uk'],
    ['mail.bank.co.uk', 'bank.co.uk'],
    ['shop.com.au', 'shop.com.au'],
  ])('%s -> %s', (domain, expected) => {
    expect(organizationalDomain(domain)).toBe(expected);
  });
});

describe('parseSenderAuthMode', () => {
  it('defaults to log and only enforces on an explicit "enforce"', () => {
    expect(parseSenderAuthMode(undefined)).toBe('log');
    expect(parseSenderAuthMode('')).toBe('log');
    expect(parseSenderAuthMode('LOG')).toBe('log');
    expect(parseSenderAuthMode('true')).toBe('log');
    expect(parseSenderAuthMode(' Enforce ')).toBe('enforce');
  });
});
