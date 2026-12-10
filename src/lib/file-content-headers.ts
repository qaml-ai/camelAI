/**
 * How chiridion serves a stored file's bytes from its own origin: the content
 * type from the file's extension, and whether it shows inline or downloads.
 * Shared by the workspace file route and the runtime scratch file route, so
 * both previews behave the same.
 */
const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.ipynb': 'application/x-ipynb+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.ts': 'application/typescript; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.webm': 'video/webm',
};

const INLINE_MIME_PREFIXES = ['image/', 'video/', 'audio/', 'text/'];

const INLINE_MIME_TYPES = new Set([
  'application/pdf',
  'application/json',
  'application/x-ndjson',
  'application/javascript',
  'application/xml',
  'application/typescript',
  'application/x-ipynb+json',
]);

export function getMimeType(filename: string): string {
  const ext = filename.includes('.') ? `.${filename.split('.').pop()?.toLowerCase()}` : '';
  return MIME_TYPES[ext] || 'application/octet-stream';
}

export function shouldDisplayInline(contentType: string): boolean {
  const normalized = contentType.split(';')[0].trim().toLowerCase();
  if (INLINE_MIME_TYPES.has(normalized)) return true;
  return INLINE_MIME_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/** A raster image: safe to show inline, since it can neither run script nor load anything. */
export function isRasterImageType(contentType: string): boolean {
  const normalized = contentType.split(';')[0].trim().toLowerCase();
  return normalized.startsWith('image/') && normalized !== 'image/svg+xml';
}

/** Keep untrusted documents in an opaque origin, including XML/SVG variants. */
export const FILE_SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads";

// The WHATWG JavaScript MIME types: with nosniff, only these run as a classic script.
const JAVASCRIPT_MIME_TYPES = new Set([
  'application/ecmascript', 'application/javascript', 'application/x-ecmascript',
  'application/x-javascript', 'text/ecmascript', 'text/javascript', 'text/javascript1.0',
  'text/javascript1.1', 'text/javascript1.2', 'text/javascript1.3', 'text/javascript1.4',
  'text/javascript1.5', 'text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript',
]);

// A stylesheet's values are readable by the page that includes it (computed styles, custom
// properties, `content:` strings).
const STYLESHEET_MIME_TYPE = 'text/css';

const isEmbedReadableMimeType = (type: string) => {
  const normalized = type.split(';')[0].trim().toLowerCase();
  return JAVASCRIPT_MIME_TYPES.has(normalized) || normalized === STYLESHEET_MIME_TYPE;
};

/**
 * Whether a page that includes this response could run or read it: a script
 * or a stylesheet, by its served Content-Type (which may come from stored
 * metadata, not the name) or by its name.
 */
export function readableWhenEmbedded(filename: string, contentType: string): boolean {
  return /\.(?:[cm]?js|css)$/i.test(filename)
    || isEmbedReadableMimeType(contentType)
    || isEmbedReadableMimeType(getMimeType(filename));
}

/** `contentType` is the Content-Type the response is actually served with. */
export function untrustedFileHeaders(filename: string, inline: boolean, contentType: string): Record<string, string> {
  const safeName = filename.replace(/["\\\p{Cc}]/gu, "_");
  return {
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${safeName}"`,
    "Content-Security-Policy": FILE_SANDBOX_CSP,
    // A sibling app host is same-site, so a page there could run a private
    // script or read a private stylesheet as the signed-in reader: only
    // camelAI's own pages may load those. Images and media stay loadable by
    // sandboxed HTML previews.
    ...(readableWhenEmbedded(filename, contentType) ? { "Cross-Origin-Resource-Policy": "same-origin" } : {}),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
}
