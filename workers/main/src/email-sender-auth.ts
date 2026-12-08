/**
 * Sender authentication for workspace email ingress.
 *
 * The SMTP envelope sender and the `From:` header are both attacker-chosen, so
 * neither proves who sent a message. Before a message is attributed to a
 * workspace member it must carry a passing, From-aligned SPF/DKIM/DMARC result
 * recorded by our receiving MTA (Cloudflare Email Routing, authserv-id
 * `mx.cloudflare.net`).
 *
 * Trust model: an MTA prepends its own `Authentication-Results` (or, when it
 * ARC-seals forwarded mail, `ARC-Authentication-Results`) header, so the
 * topmost such header is the receiver's verdict; anything below it was
 * supplied by the sender or an upstream hop and is ignored. If the topmost
 * header is not from a trusted authserv-id, the message is unauthenticated.
 *
 * Alignment (RFC 7489):
 * - `dmarc=pass` whose `header.from` is the From domain, or
 * - `dkim=pass` whose `header.d` is the From domain or a parent of it, or
 * - `spf=pass` whose `smtp.mailfrom` domain is the From domain or a parent.
 * A DKIM/SPF pass for an unrelated domain (the attacker's own) never counts.
 */

export const DEFAULT_TRUSTED_AUTHSERV_IDS = ['mx.cloudflare.net'] as const;

export interface RawHeaderField {
  name: string;
  value: string;
}

/** Ordered header fields (top to bottom) of an RFC 5322 message, unfolded. */
export function parseRawHeaderFields(raw: ArrayBuffer | Uint8Array | string): RawHeaderField[] {
  const text = typeof raw === 'string'
    ? raw
    : new TextDecoder('utf-8', { fatal: false }).decode(
      // Headers are small; cap the decode so a huge body is not decoded twice.
      (raw instanceof Uint8Array ? raw : new Uint8Array(raw)).subarray(0, 256 * 1024),
    );
  const normalized = text.replace(/\r\n/g, '\n');
  const end = normalized.indexOf('\n\n');
  const headerBlock = end >= 0 ? normalized.slice(0, end) : normalized;

  const fields: RawHeaderField[] = [];
  for (const line of headerBlock.split('\n')) {
    if (/^[ \t]/.test(line) && fields.length > 0) {
      fields[fields.length - 1]!.value += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    fields.push({ name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() });
  }
  return fields;
}

function stripComments(value: string): string {
  let out = '';
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === '\\' && i + 1 < value.length) {
      if (depth === 0) out += ch + value[i + 1];
      i++;
      continue;
    }
    if (ch === '"' && depth === 0) quoted = !quoted;
    if (!quoted && ch === '(') { depth++; continue; }
    if (!quoted && ch === ')' && depth > 0) { depth--; continue; }
    if (depth === 0) out += ch;
  }
  return out;
}

export interface AuthenticationResult {
  method: string;
  result: string;
  properties: Record<string, string>;
}

export interface ParsedAuthenticationResults {
  authservId: string;
  results: AuthenticationResult[];
}

/** Parses an RFC 8601 Authentication-Results (or ARC-Authentication-Results) value. */
export function parseAuthenticationResults(value: string): ParsedAuthenticationResults | null {
  const parts = stripComments(value)
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  // ARC-Authentication-Results carries an instance tag first: "i=1; authserv-id; ...".
  if (parts[0] && /^i\s*=\s*\d+$/i.test(parts[0])) parts.shift();
  const head = parts.shift();
  if (!head) return null;
  const authservId = head.split(/\s+/)[0]!.toLowerCase();
  if (!authservId) return null;

  const results: AuthenticationResult[] = [];
  for (const part of parts) {
    const tokens = part.split(/\s+/).filter(Boolean);
    const first = tokens.shift();
    const match = first?.match(/^([a-z0-9_.-]+)\s*=\s*([a-z0-9_-]+)$/i);
    if (!match) continue;
    const properties: Record<string, string> = {};
    for (const token of tokens) {
      const eq = token.indexOf('=');
      if (eq <= 0) continue;
      properties[token.slice(0, eq).toLowerCase()] = token.slice(eq + 1).replace(/^"|"$/g, '').toLowerCase();
    }
    results.push({ method: match[1]!.toLowerCase(), result: match[2]!.toLowerCase(), properties });
  }
  return { authservId, results };
}

/** The single mailbox address in a From header, lowercased; null when absent or ambiguous. */
export function parseSingleFromAddress(value: string): { address: string; domain: string } | null {
  // Drop comments and quoted display names so "victim@x" in a display name or
  // comment cannot stand in for the real address.
  const withoutComments = stripComments(value);
  const withoutQuoted = withoutComments.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  const angle = withoutQuoted.match(/<([^<>]*)>/g);
  let candidate: string;
  if (angle) {
    if (angle.length !== 1) return null;
    candidate = angle[0]!.slice(1, -1);
  } else {
    candidate = withoutQuoted;
  }
  candidate = candidate.trim().toLowerCase();
  if (candidate.includes(',') || /\s/.test(candidate)) return null;
  if ((candidate.match(/@/g) ?? []).length !== 1) return null;
  const at = candidate.indexOf('@');
  const local = candidate.slice(0, at);
  const domain = candidate.slice(at + 1).replace(/\.$/, '');
  if (!local || !/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(domain)) return null;
  return { address: `${local}@${domain}`, domain };
}

function isAligned(authDomain: string | undefined, fromDomain: string): boolean {
  if (!authDomain) return false;
  const domain = authDomain.replace(/\.$/, '').toLowerCase();
  // A single-label "domain" (a TLD) never aligns.
  if (!domain.includes('.')) return false;
  return fromDomain === domain || fromDomain.endsWith(`.${domain}`);
}

function domainOfAddress(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const at = value.lastIndexOf('@');
  return at >= 0 ? value.slice(at + 1) : value;
}

export type SenderAuthenticationVerdict =
  | { ok: true; fromAddress: string; fromDomain: string; method: 'dmarc' | 'dkim' | 'spf' }
  | {
    ok: false;
    reason:
      | 'missing_from'
      | 'ambiguous_from'
      | 'missing_authentication_results'
      | 'untrusted_authserv_id'
      | 'not_aligned_pass';
  };

export function verifySenderAuthentication(
  headers: readonly RawHeaderField[],
  options: { trustedAuthservIds?: readonly string[] } = {},
): SenderAuthenticationVerdict {
  const fromHeaders = headers.filter((field) => field.name === 'from');
  if (fromHeaders.length === 0) return { ok: false, reason: 'missing_from' };
  if (fromHeaders.length !== 1) return { ok: false, reason: 'ambiguous_from' };
  const from = parseSingleFromAddress(fromHeaders[0]!.value);
  if (!from) return { ok: false, reason: 'ambiguous_from' };

  const topmost = headers.find((field) =>
    field.name === 'authentication-results' || field.name === 'arc-authentication-results');
  if (!topmost) return { ok: false, reason: 'missing_authentication_results' };
  const parsed = parseAuthenticationResults(topmost.value);
  const trusted = (options.trustedAuthservIds?.length
    ? options.trustedAuthservIds
    : DEFAULT_TRUSTED_AUTHSERV_IDS).map((id) => id.trim().toLowerCase()).filter(Boolean);
  if (!parsed || !trusted.includes(parsed.authservId)) {
    return { ok: false, reason: 'untrusted_authserv_id' };
  }

  for (const result of parsed.results) {
    if (result.result !== 'pass') continue;
    if (result.method === 'dmarc' && result.properties['header.from'] === from.domain) {
      return { ok: true, fromAddress: from.address, fromDomain: from.domain, method: 'dmarc' };
    }
    if (result.method === 'dkim' && isAligned(result.properties['header.d'], from.domain)) {
      return { ok: true, fromAddress: from.address, fromDomain: from.domain, method: 'dkim' };
    }
    if (
      result.method === 'spf' &&
      isAligned(domainOfAddress(result.properties['smtp.mailfrom']), from.domain)
    ) {
      return { ok: true, fromAddress: from.address, fromDomain: from.domain, method: 'spf' };
    }
  }
  return { ok: false, reason: 'not_aligned_pass' };
}

export function parseTrustedAuthservIds(value: string | undefined): string[] | undefined {
  const ids = value?.split(',').map((id) => id.trim().toLowerCase()).filter(Boolean);
  return ids?.length ? ids : undefined;
}
