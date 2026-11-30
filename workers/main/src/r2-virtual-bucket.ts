/**
 * R2VirtualBucket - WorkerEntrypoint that provides workspace-scoped R2 storage.
 *
 * During deploy, any `r2_bucket` bindings declared by the user are transparently
 * replaced with service bindings pointing to this entrypoint. Each binding
 * carries `props: { workspaceId, bucketName }` and all R2 keys are prefixed
 * with `user-data/{workspaceId}/{bucketName}/` for tenant isolation.
 *
 * User workers declare R2 buckets normally and use them like:
 *   const obj = await env.MY_BUCKET.get('myfile.json');
 *   await env.MY_BUCKET.put('data.json', JSON.stringify(data));
 */

import { WorkerEntrypoint } from 'cloudflare:workers';

interface R2VirtualBucketEnv {
  R2_BUCKET: R2Bucket;
}

interface R2VirtualBucketProps {
  workspaceId: string;
  bucketName: string;
}

/** Metadata returned for stored objects. Mirrors the serializable R2Object fields. */
export interface StorageObjectMetadata {
  key: string;
  version: string;
  size: number;
  etag: string;
  httpEtag: string;
  checksums: R2StringChecksums;
  uploaded: Date;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
  range?: R2Range;
  storageClass: string;
  ssecKeyMd5?: string;
  writeHttpMetadata(headers: Headers): void;
}

export interface VirtualR2ObjectBody extends StorageObjectMetadata {
  readonly body: ReadableStream;
  readonly bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  json<T>(): Promise<T>;
  blob(): Promise<Blob>;
}

/** Result from list operations. */
export interface StorageListResult {
  objects: StorageObjectMetadata[];
  truncated: boolean;
  cursor?: string;
  delimitedPrefixes: string[];
}

/** Options for list operations. */
export interface StorageListOptions {
  prefix?: string;
  limit?: number;
  cursor?: string;
  delimiter?: string;
  include?: ('httpMetadata' | 'customMetadata')[];
}

/** Result from creating a multipart upload. */
export interface StorageMultipartUpload {
  key: string;
  uploadId: string;
}

/** An uploaded part reference. */
export interface StorageUploadedPart {
  partNumber: number;
  etag: string;
}

import {
  APP_R2_KEY_PREFIX,
  appR2BucketPrefix,
  appR2WorkspacePrefix,
  isValidAppR2BucketName,
  sanitizeAllowedR2Buckets,
} from './r2-bucket-names.js';

export {
  APP_R2_KEY_PREFIX,
  appR2BucketPrefix,
  appR2WorkspacePrefix,
  isValidAppR2BucketName,
  sanitizeAllowedR2Buckets,
};

/**
 * Largest object the buffering readers (`arrayBuffer`/`bytes`/`text`/`json`/
 * `blob`) will materialize. Those readers build the whole value in THIS
 * isolate before it crosses the RPC boundary, and this entrypoint runs in the
 * dispatcher's shared isolate: one tenant's 200 MB `arrayBuffer()` would OOM
 * the isolate and fail every co-tenant request in flight. `body` is a stream
 * and has no limit; the error tells the app to use it.
 */
export const R2_VIRTUAL_BUFFERED_READ_MAX_BYTES = 32 * 1024 * 1024;

/** Bytes an R2 get actually returns: the range when one was requested, else the object. */
export function r2ObjectBodyBytes(obj: Pick<R2Object, 'size' | 'range'>): number {
  const range = obj.range;
  if (!range) return obj.size;
  if ('suffix' in range && typeof range.suffix === 'number') {
    return Math.min(range.suffix, obj.size);
  }
  const offset = 'offset' in range && typeof range.offset === 'number' ? range.offset : 0;
  if ('length' in range && typeof range.length === 'number') {
    return Math.min(range.length, Math.max(0, obj.size - offset));
  }
  return Math.max(0, obj.size - offset);
}

function r2ScopePrefix(props: R2VirtualBucketProps): string {
  return `${appR2BucketPrefix(props.workspaceId, props.bucketName)}/`;
}

/** Validate a key to prevent path traversal and other abuse. */
function validateR2Key(key: string): void {
  if (key.includes('..')) {
    throw new Error('Invalid key: path traversal ("..") is not allowed');
  }
  if (key.startsWith('/')) {
    throw new Error('Invalid key: must not start with "/"');
  }
  if (key.length === 0) {
    throw new Error('Invalid key: must not be empty');
  }
  if (key.length > 1024) {
    throw new Error('Invalid key: exceeds maximum length of 1024 characters');
  }
}

/** Prefix a user-provided key with the workspace + bucket scope. */
function r2ScopedKey(props: R2VirtualBucketProps, key: string): string {
  validateR2Key(key);
  return `${r2ScopePrefix(props)}${key}`;
}

/** Strip the workspace + bucket prefix from an R2 key to return the user-facing key. */
function r2UnscopedKey(props: R2VirtualBucketProps, fullKey: string): string {
  const prefix = r2ScopePrefix(props);
  if (fullKey.startsWith(prefix)) {
    return fullKey.slice(prefix.length);
  }
  return fullKey;
}

/** Convert an R2Object to a serializable metadata object with native R2 field names. */
function toR2Metadata(props: R2VirtualBucketProps, obj: R2Object): StorageObjectMetadata {
  return {
    key: r2UnscopedKey(props, obj.key),
    version: obj.version,
    size: obj.size,
    etag: obj.etag,
    httpEtag: obj.httpEtag,
    checksums: obj.checksums.toJSON(),
    uploaded: obj.uploaded,
    httpMetadata: obj.httpMetadata,
    customMetadata: obj.customMetadata,
    range: obj.range,
    storageClass: obj.storageClass,
    ssecKeyMd5: obj.ssecKeyMd5,
    writeHttpMetadata(headers: Headers) {
      obj.writeHttpMetadata(headers);
    },
  };
}

/**
 * The R2ObjectBody-shaped result of `get`, WITHOUT buffering the object.
 *
 * Over RPC the `body` getter is evaluated once, when the result is
 * serialized, and the R2 stream it returns is pumped to the caller as the
 * caller reads it — no copy is held here. That hands the one R2 stream to
 * `body`, so a reader method called afterwards cannot read it again; those
 * readers re-fetch the same object version from R2 (`onlyIf.etagMatches`,
 * so a concurrent overwrite is an error rather than mixed bytes) and
 * materialize at most R2_VIRTUAL_BUFFERED_READ_MAX_BYTES. Like a native
 * R2ObjectBody, each result can be read once.
 */
function toR2ObjectBody(
  bucket: R2Bucket,
  props: R2VirtualBucketProps,
  obj: R2ObjectBody,
  scopedKey: string,
  options: R2GetOptions | undefined,
): VirtualR2ObjectBody {
  const metadata = toR2Metadata(props, obj);
  const userKey = metadata.key;
  const bodyBytes = r2ObjectBodyBytes(obj);
  let streamHandedOut = false;
  let bodyUsed = false;

  const takeStream = async (): Promise<ReadableStream> => {
    if (bodyUsed) {
      throw new TypeError(
        `Body for "${userKey}" has already been used. It can only be used once.`,
      );
    }
    bodyUsed = true;
    if (!streamHandedOut) {
      streamHandedOut = true;
      return obj.body;
    }
    const again = await bucket.get(scopedKey, {
      ...options,
      onlyIf: { etagMatches: obj.etag },
    });
    if (!again || !('body' in again)) {
      throw new Error(
        `Object "${userKey}" changed or was deleted while it was being read`,
      );
    }
    return again.body;
  };

  const buffered = async (): Promise<Response> => {
    if (bodyBytes > R2_VIRTUAL_BUFFERED_READ_MAX_BYTES) {
      throw new RangeError(
        `Object "${userKey}" is ${bodyBytes} bytes; arrayBuffer()/bytes()/text()/json()/blob() ` +
          `read at most ${R2_VIRTUAL_BUFFERED_READ_MAX_BYTES} bytes. Stream it with .body instead.`,
      );
    }
    return new Response(await takeStream());
  };

  return {
    ...metadata,
    get body() {
      // Serialized once per result (RPC) or read once locally; a second
      // local read of a stream already handed out is a programming error.
      if (streamHandedOut) {
        throw new TypeError(`Body for "${userKey}" has already been used. It can only be used once.`);
      }
      streamHandedOut = true;
      return obj.body;
    },
    get bodyUsed() {
      return bodyUsed;
    },
    async arrayBuffer() {
      return (await buffered()).arrayBuffer();
    },
    async bytes() {
      return new Uint8Array(await (await buffered()).arrayBuffer());
    },
    async text() {
      return (await buffered()).text();
    },
    async json<T>() {
      return (await buffered()).json() as Promise<T>;
    },
    async blob() {
      return (await buffered()).blob();
    },
  };
}

/**
 * IMPORTANT: Keep all internal helpers module-scoped (never prototype methods
 * or getters, even TypeScript `private` ones) because Workers RPC exposes
 * every method and getter on a `WorkerEntrypoint` prototype.
 */
export class R2VirtualBucket extends WorkerEntrypoint<R2VirtualBucketEnv, R2VirtualBucketProps> {
  // =========================================================================
  // Public API
  // =========================================================================

  /** Get object metadata without the body. */
  async head(key: string): Promise<StorageObjectMetadata | null> {
    const obj = await this.env.R2_BUCKET.head(r2ScopedKey(this.ctx.props, key));
    return obj ? toR2Metadata(this.ctx.props, obj) : null;
  }

  /** Get an object body using the same reader methods as a native R2ObjectBody. */
  async get(
    key: string,
    options?: R2GetOptions
  ): Promise<VirtualR2ObjectBody | StorageObjectMetadata | null> {
    const scopedKey = r2ScopedKey(this.ctx.props, key);
    const obj = await this.env.R2_BUCKET.get(scopedKey, options);
    if (!obj) return null;

    if ('body' in obj) {
      return toR2ObjectBody(this.env.R2_BUCKET, this.ctx.props, obj, scopedKey, options);
    }
    return toR2Metadata(this.ctx.props, obj);
  }

  /** Store an object. Accepts the same value/options shapes as native R2Bucket.put. */
  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions
  ): Promise<StorageObjectMetadata | null> {
    const obj = await this.env.R2_BUCKET.put(r2ScopedKey(this.ctx.props, key), value, options);
    return obj ? toR2Metadata(this.ctx.props, obj) : null;
  }

  /** Delete one or more objects. */
  async delete(keys: string | string[]): Promise<void> {
    const keyArray = Array.isArray(keys) ? keys : [keys];
    const scopedKeys = keyArray.map(k => r2ScopedKey(this.ctx.props, k));
    await this.env.R2_BUCKET.delete(scopedKeys);
  }

  /** List objects with workspace+bucket-scoped prefix. User prefixes are relative. */
  async list(options?: StorageListOptions): Promise<StorageListResult> {
    const sp = r2ScopePrefix(this.ctx.props);
    const fullPrefix = options?.prefix ? `${sp}${options.prefix}` : sp;

    const result = await this.env.R2_BUCKET.list({
      prefix: fullPrefix,
      limit: options?.limit,
      cursor: options?.cursor,
      delimiter: options?.delimiter,
      include: options?.include,
    });

    return {
      objects: result.objects.map(obj => toR2Metadata(this.ctx.props, obj)),
      truncated: result.truncated,
      cursor: result.truncated ? result.cursor : undefined,
      delimitedPrefixes: result.delimitedPrefixes.map(p =>
        p.startsWith(sp) ? p.slice(sp.length) : p
      ),
    };
  }

  // =========================================================================
  // Multipart Upload
  // =========================================================================

  /** Create a new multipart upload. */
  async createMultipartUpload(
    key: string,
    options?: R2MultipartOptions
  ): Promise<StorageMultipartUpload> {
    const upload = await this.env.R2_BUCKET.createMultipartUpload(r2ScopedKey(this.ctx.props, key), options);
    return { key, uploadId: upload.uploadId };
  }

  /** Upload a part of a multipart upload. */
  async uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
    options?: R2UploadPartOptions
  ): Promise<StorageUploadedPart> {
    const upload = this.env.R2_BUCKET.resumeMultipartUpload(r2ScopedKey(this.ctx.props, key), uploadId);
    const part = await upload.uploadPart(partNumber, value, options);
    return { partNumber: part.partNumber, etag: part.etag };
  }

  /** Complete a multipart upload. */
  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: StorageUploadedPart[]
  ): Promise<StorageObjectMetadata> {
    const upload = this.env.R2_BUCKET.resumeMultipartUpload(r2ScopedKey(this.ctx.props, key), uploadId);
    const obj = await upload.complete(parts);
    return toR2Metadata(this.ctx.props, obj);
  }

  /** Abort a multipart upload. */
  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    const upload = this.env.R2_BUCKET.resumeMultipartUpload(r2ScopedKey(this.ctx.props, key), uploadId);
    await upload.abort();
  }
}
