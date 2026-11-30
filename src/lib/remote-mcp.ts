
export const REMOTE_MCP_AUTH_TYPES = ['none', 'bearer', 'custom_header', 'oauth'] as const;

const LOCAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

function parseIPv4(hostname: string): number[] | null {
  const parts = hostname.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => {
    if (!/^\d+$/.test(part)) return Number.NaN;
    return Number.parseInt(part, 10);
  });
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return null;
  }
  return octets;
}

function isPrivateIPv4(octets: number[]): boolean {
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '');
  return (
    LOCAL_HOSTNAMES.has(normalized) ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal')
  );
}

function parseIPv6Words(raw: string): number[] | null {
  let body = raw.toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIndex = body.indexOf('%');
  if (zoneIndex !== -1) body = body.slice(0, zoneIndex);
  if (body.includes(':::')) return null;

  let tailWords: number[] = [];
  const lastColon = body.lastIndexOf(':');
  if (lastColon !== -1 && body.slice(lastColon + 1).includes('.')) {
    const ipv4 = parseIPv4(body.slice(lastColon + 1));
    if (!ipv4) return null;
    tailWords = [(ipv4[0]! << 8) | ipv4[1]!, (ipv4[2]! << 8) | ipv4[3]!];
    body = body.slice(0, lastColon + 1);
  }

  const doubleIndex = body.indexOf('::');
  if (doubleIndex !== body.lastIndexOf('::')) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const piece of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      groups.push(Number.parseInt(piece, 16));
    }
    return groups;
  };

  if (doubleIndex === -1) {
    const groups = parseGroups(body);
    if (!groups) return null;
    const words = [...groups, ...tailWords];
    return words.length === 8 ? words : null;
  }

  const head = parseGroups(body.slice(0, doubleIndex));
  const tail = parseGroups(body.slice(doubleIndex + 2).replace(/:$/, ''));
  if (!head || !tail) return null;
  const filled = [...tail, ...tailWords];
  if (head.length + filled.length > 7) return null;
  return [
    ...head,
    ...Array.from({ length: 8 - head.length - filled.length }, () => 0),
    ...filled,
  ];
}

function isBlockedIPv6(hostname: string): boolean {
  const words = parseIPv6Words(hostname);
  if (!words) return true;
  // Unspecified :: and loopback ::1
  if (words.every((word) => word === 0)) return true;
  if (words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return true;
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
  if (words.slice(0, 5).every((word) => word === 0) && (words[5] === 0xffff || words[5] === 0)) {
    return true;
  }
  const top = words[0]!;
  // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
  if ((top & 0xfe00) === 0xfc00) return true;
  if ((top & 0xffc0) === 0xfe80) return true;
  if ((top & 0xff00) === 0xff00) return true;
  // NAT64 well-known prefix 64:ff9b::/96
  if (top === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
    return true;
  }
  // Documentation range 2001:db8::/32
  if (top === 0x2001 && words[1] === 0x0db8) return true;
  return false;
}

/**
 * Returns a human-readable SSRF violation reason if `hostname` points to a
 * local/internal host or a private, loopback, link-local, or reserved IP.
 * Returns null when the hostname is allowed for outbound HTTP requests.
 */
export function getOutboundHostViolation(hostname: string): string | null {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!normalized) {
    return 'must include a hostname';
  }
  if (isLocalHostname(normalized)) {
    return 'must not point to a local hostname';
  }
  const ipv4 = parseIPv4(normalized);
  if (ipv4 && isPrivateIPv4(ipv4)) {
    return 'must not point to a private, loopback, or link-local IP address';
  }
  if (normalized.includes(':') && isBlockedIPv6(normalized)) {
    return 'must not point to a private, loopback, or link-local IP address';
  }
  return null;
}

/**
 * Validate an outbound HTTP(S) URL against protocol, embedded-credential, and
 * SSRF host/IP restrictions. Throws an Error with `{ status: 400 }` on failure.
 */
export function validateOutboundHttpUrl(
  rawUrl: string | URL,
  options?: { requireHttps?: boolean; label?: string },
): URL {
  const label = options?.label ?? 'URL';
  let url: URL;
  try {
    url = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(rawUrl.trim());
  } catch {
    throw Object.assign(new Error(`${label} must be a valid URL.`), { status: 400 });
  }
  if (options?.requireHttps) {
    if (url.protocol !== 'https:') {
      throw Object.assign(new Error(`${label} must use HTTPS.`), { status: 400 });
    }
  } else if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw Object.assign(new Error(`${label} must use http or https.`), { status: 400 });
  }
  if (url.username || url.password) {
    throw Object.assign(new Error(`${label} must not include embedded credentials.`), { status: 400 });
  }
  const violation = getOutboundHostViolation(url.hostname);
  if (violation) {
    throw Object.assign(new Error(`${label} ${violation}.`), { status: 400 });
  }
  return url;
}

export function validateRemoteMcpUrl(rawUrl: unknown): string[] {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return ['Server URL is required'];
  }

  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return ['Server URL must be a valid URL'];
  }

  if (url.protocol !== 'https:') {
    return ['Remote MCP server URL must use HTTPS'];
  }
  if (url.username || url.password) {
    return ['Server URL must not include embedded credentials'];
  }

  const violation = getOutboundHostViolation(url.hostname);
  if (violation) {
    return [`Remote MCP server URL ${violation}`];
  }

  return [];
}

export function validateRemoteMcpConnection(
  config: Record<string, unknown>,
  credentials: Record<string, unknown> = {}
): string[] {
  const errors = validateRemoteMcpUrl(config.server_url);
  const authType = typeof config.auth_type === 'string' ? config.auth_type : 'none';

  if (!REMOTE_MCP_AUTH_TYPES.includes(authType as (typeof REMOTE_MCP_AUTH_TYPES)[number])) {
    errors.push('Authentication type is invalid');
  }
  if (authType === 'custom_header') {
    const header = typeof config.auth_header === 'string' ? config.auth_header.trim() : '';
    if (!header) {
      errors.push('Custom auth header name is required');
    } else if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(header)) {
      errors.push('Custom auth header name is invalid');
    }
  }
  if (
    (authType === 'bearer' || authType === 'custom_header') &&
    (typeof credentials.token !== 'string' || !credentials.token.trim())
  ) {
    errors.push('Token is required');
  }

  return errors;
}

export function normalizeRemoteMcpUrl(rawUrl: string): string {
  const url = new URL(rawUrl.trim());
  url.hash = '';
  return url.toString();
}
