/**
 * Sender authentication for workspace email ingress.
 *
 * The SMTP envelope sender and the `From:` header are both attacker-chosen, so
 * neither proves who sent a message. Before a message is attributed to a
 * workspace member it must carry a passing, From-aligned SPF/DKIM/DMARC result
 * recorded by our receiving MTA (Cloudflare Email Routing, authserv-id
 * `mx.cloudflare.net`).
 *
 * Trust model: our receiving MTA adds its own `Authentication-Results` (or,
 * when it ARC-seals forwarded mail, `ARC-Authentication-Results`) header.
 * Upstream hops add theirs too (M365 puts an `ARC-Authentication-Results:
 * i=1; mx.microsoft.com` on top), so every results header is scanned and the
 * TOPMOST one from a trusted authserv-id is used. Headers from other
 * authserv-ids are ignored. This relies on the receiving MTA adding its
 * header above anything the sender supplied (true for an MTA that prepends);
 * it has NOT yet been verified that Cloudflare Email Routing exposes such a
 * header to Email Workers (see workerd#6740), which is why ingress defaults
 * to `EMAIL_INGRESS_SENDER_AUTH_MODE=log` until staging mail confirms it.
 *
 * Alignment (RFC 7489, relaxed mode):
 * - `dmarc=pass` whose `header.from` is the From domain, or
 * - `dkim=pass` whose `header.d` has the same organizational domain as the
 *   From domain (either may be a subdomain of the other), or
 * - `spf=pass` whose `smtp.mailfrom` domain has the same organizational
 *   domain as the From domain.
 * A DKIM/SPF pass for an unrelated domain (the attacker's own) never counts.
 *
 * Organizational domain: a small built-in list of multi-label public
 * suffixes (co.uk, com.au, ...) plus "last two labels" otherwise. LIMITS: this
 * is not the full Public Suffix List, so for an unlisted multi-label suffix
 * (e.g. a private registry like `*.github.io` or an unlisted ccTLD second
 * level) two unrelated registrants can look aligned. Exploiting that needs a
 * passing DKIM/SPF for a sibling under the same unlisted suffix as a member's
 * domain; a `dmarc=pass` (which the MTA computes with the real PSL) is
 * unaffected.
 */

export const DEFAULT_TRUSTED_AUTHSERV_IDS = ['mx.cloudflare.net'] as const;

const AUTH_RESULTS_HEADERS = new Set(['authentication-results', 'arc-authentication-results']);
/** Header names worth reporting (names only) when diagnosing sender auth. */
const AUTH_RELATED_HEADERS = new Set([
  'authentication-results',
  'arc-authentication-results',
  'arc-seal',
  'arc-message-signature',
  'dkim-signature',
  'received-spf',
  'x-ms-exchange-authentication-results',
]);

/**
 * Multi-label public suffixes under which registrations happen at the third
 * label. Not the full PSL; see the module comment for the limits.
 */
const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'ltd.uk', 'plc.uk', 'me.uk', 'net.uk', 'sch.uk', 'nhs.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au',
  'co.nz', 'org.nz', 'net.nz', 'ac.nz', 'govt.nz',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'co.kr', 'or.kr', 'ac.kr',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'com.mx', 'org.mx', 'gob.mx',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  'com.hk', 'org.hk', 'edu.hk',
  'com.sg', 'edu.sg', 'gov.sg',
  'com.tw', 'org.tw', 'edu.tw',
  'co.in', 'net.in', 'org.in', 'ac.in', 'gov.in',
  'co.za', 'org.za', 'ac.za', 'gov.za',
  'com.ar', 'com.co', 'com.tr', 'com.my', 'com.ph', 'com.vn', 'com.pk', 'com.eg', 'com.sa',
  'co.il', 'ac.il', 'co.id', 'ac.id', 'co.th', 'ac.th',
]);

/** Organizational domain (RFC 7489 §3.2) using the small suffix list above. */
export function organizationalDomain(domain: string): string {
  const labels = domain.toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  const take = MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) ? 3 : 2;
  return labels.slice(-take).join('.');
}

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
  // A bare public suffix never aligns with anything.
  if (!domain.includes('.') || MULTI_LABEL_PUBLIC_SUFFIXES.has(domain)) return false;
  return organizationalDomain(domain) === organizationalDomain(fromDomain);
}

function domainOfAddress(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const at = value.lastIndexOf('@');
  return at >= 0 ? value.slice(at + 1) : value;
}

export type SenderAuthenticationFailure =
  | 'missing_from'
  | 'ambiguous_from'
  | 'missing_authentication_results'
  | 'untrusted_authserv_id'
  | 'not_aligned_pass';

/**
 * Value-free description of the auth headers, for logging: names, positions
 * and authserv-ids only (never header values or addresses).
 */
export interface SenderAuthenticationDiagnostics {
  /** From domain when the From header parsed (no local part). */
  fromDomain: string | null;
  /** Name of the topmost Authentication-Results / ARC-Authentication-Results header. */
  topmostAuthHeader: string | null;
  topmostAuthservId: string | null;
  /** Name, and 0-based position among results headers, of the header used. */
  trustedAuthHeader: string | null;
  trustedAuthHeaderIndex: number | null;
  /** authserv-id of every results header, top to bottom. */
  authservIds: string[];
  /** Auth-related header names present, top to bottom. */
  authHeaderNames: string[];
}

export type SenderAuthenticationVerdict =
  | {
    ok: true;
    fromAddress: string;
    fromDomain: string;
    method: 'dmarc' | 'dkim' | 'spf';
    diagnostics: SenderAuthenticationDiagnostics;
  }
  | { ok: false; reason: SenderAuthenticationFailure; diagnostics: SenderAuthenticationDiagnostics };

export function verifySenderAuthentication(
  headers: readonly RawHeaderField[],
  options: { trustedAuthservIds?: readonly string[] } = {},
): SenderAuthenticationVerdict {
  const resultsHeaders = headers
    .filter((field) => AUTH_RESULTS_HEADERS.has(field.name))
    .map((field) => ({ name: field.name, parsed: parseAuthenticationResults(field.value) }));
  const diagnostics: SenderAuthenticationDiagnostics = {
    fromDomain: null,
    topmostAuthHeader: resultsHeaders[0]?.name ?? null,
    topmostAuthservId: resultsHeaders[0]?.parsed?.authservId ?? null,
    trustedAuthHeader: null,
    trustedAuthHeaderIndex: null,
    authservIds: resultsHeaders.map((header) => header.parsed?.authservId ?? '(unparsed)'),
    authHeaderNames: headers.filter((field) => AUTH_RELATED_HEADERS.has(field.name)).map((field) => field.name),
  };
  const fail = (reason: SenderAuthenticationFailure): SenderAuthenticationVerdict =>
    ({ ok: false, reason, diagnostics });

  const fromHeaders = headers.filter((field) => field.name === 'from');
  if (fromHeaders.length === 0) return fail('missing_from');
  if (fromHeaders.length !== 1) return fail('ambiguous_from');
  const from = parseSingleFromAddress(fromHeaders[0]!.value);
  if (!from) return fail('ambiguous_from');
  diagnostics.fromDomain = from.domain;

  if (resultsHeaders.length === 0) return fail('missing_authentication_results');
  const trusted = (options.trustedAuthservIds?.length
    ? options.trustedAuthservIds
    : DEFAULT_TRUSTED_AUTHSERV_IDS).map((id) => id.trim().toLowerCase()).filter(Boolean);
  const trustedIndex = resultsHeaders.findIndex((header) =>
    header.parsed !== null && trusted.includes(header.parsed.authservId));
  if (trustedIndex < 0) return fail('untrusted_authserv_id');
  const chosen = resultsHeaders[trustedIndex]!;
  diagnostics.trustedAuthHeader = chosen.name;
  diagnostics.trustedAuthHeaderIndex = trustedIndex;

  for (const result of chosen.parsed!.results) {
    if (result.result !== 'pass') continue;
    const base = { ok: true as const, fromAddress: from.address, fromDomain: from.domain, diagnostics };
    if (result.method === 'dmarc' && result.properties['header.from'] === from.domain) {
      return { ...base, method: 'dmarc' };
    }
    if (result.method === 'dkim' && isAligned(result.properties['header.d'], from.domain)) {
      return { ...base, method: 'dkim' };
    }
    if (
      result.method === 'spf' &&
      isAligned(domainOfAddress(result.properties['smtp.mailfrom']), from.domain)
    ) {
      return { ...base, method: 'spf' };
    }
  }
  return fail('not_aligned_pass');
}

export type SenderAuthMode = 'log' | 'enforce';

/** `EMAIL_INGRESS_SENDER_AUTH_MODE`: "enforce" to reject; anything else logs only. */
export function parseSenderAuthMode(value: string | undefined): SenderAuthMode {
  return value?.trim().toLowerCase() === 'enforce' ? 'enforce' : 'log';
}

export function parseTrustedAuthservIds(value: string | undefined): string[] | undefined {
  const ids = value?.split(',').map((id) => id.trim().toLowerCase()).filter(Boolean);
  return ids?.length ? ids : undefined;
}
