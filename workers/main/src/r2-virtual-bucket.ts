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

export class R2VirtualBucket extends WorkerEntrypoint<R2VirtualBucketEnv, R2VirtualBucketProps> {
  private get workspaceId(): string {
    return this.ctx.props.workspaceId;
  }

  private get bucketName(): string {
    return this.ctx.props.bucketName;
  }

  private get bucket(): R2Bucket {
    return this.env.R2_BUCKET;
  }

  /** Full prefix for this workspace + bucket. */
  private get scopePrefix(): string {
    return `${appR2WorkspacePrefix(this.workspaceId)}/${this.bucketName}/`;
  }

  /** Prefix a user-provided key with the workspace + bucket scope. */
  private scopedKey(key: string): string {
    this.validateKey(key);
    return `${this.scopePrefix}${key}`;
  }

  /** Strip the workspace + bucket prefix from an R2 key to return the user-facing key. */
  private unscopedKey(fullKey: string): string {
    if (fullKey.startsWith(this.scopePrefix)) {
      return fullKey.slice(this.scopePrefix.length);
    }
    return fullKey;
  }

  /** Validate a key to prevent path traversal and other abuse. */
  private validateKey(key: string): void {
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

  /** Convert an R2Object to a serializable metadata object with native R2 field names. */
  private toMetadata(obj: R2Object): StorageObjectMetadata {
    return {
      key: this.unscopedKey(obj.key),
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
  private toObjectBody(
    obj: R2ObjectBody,
    scopedKey: string,
    options: R2GetOptions | undefined,
  ): VirtualR2ObjectBody {
    const metadata = this.toMetadata(obj);
    const bucket = this.bucket;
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

  // =========================================================================
  // Public API
  // =========================================================================

  /** Get object metadata without the body. */
  async head(key: string): Promise<StorageObjectMetadata | null> {
    const obj = await this.bucket.head(this.scopedKey(key));
    return obj ? this.toMetadata(obj) : null;
  }

  /** Get an object body using the same reader methods as a native R2ObjectBody. */
  async get(
    key: string,
    options?: R2GetOptions
  ): Promise<VirtualR2ObjectBody | StorageObjectMetadata | null> {
    const scopedKey = this.scopedKey(key);
    const obj = await this.bucket.get(scopedKey, options);
    if (!obj) return null;

    if ('body' in obj) {
      return this.toObjectBody(obj, scopedKey, options);
    }
    return this.toMetadata(obj);
  }

  /** Store an object. Accepts the same value/options shapes as native R2Bucket.put. */
  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions
  ): Promise<StorageObjectMetadata | null> {
    const obj = await this.bucket.put(this.scopedKey(key), value, options);
    return obj ? this.toMetadata(obj) : null;
  }

  /** Delete one or more objects. */
  async delete(keys: string | string[]): Promise<void> {
    const keyArray = Array.isArray(keys) ? keys : [keys];
    const scopedKeys = keyArray.map(k => this.scopedKey(k));
    await this.bucket.delete(scopedKeys);
  }

  /** List objects with workspace+bucket-scoped prefix. User prefixes are relative. */
  async list(options?: StorageListOptions): Promise<StorageListResult> {
    const sp = this.scopePrefix;
    const fullPrefix = options?.prefix ? `${sp}${options.prefix}` : sp;

    const result = await this.bucket.list({
      prefix: fullPrefix,
      limit: options?.limit,
      cursor: options?.cursor,
      delimiter: options?.delimiter,
      include: options?.include,
    });

    return {
      objects: result.objects.map(obj => this.toMetadata(obj)),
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
    const upload = await this.bucket.createMultipartUpload(this.scopedKey(key), options);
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
    const upload = this.bucket.resumeMultipartUpload(this.scopedKey(key), uploadId);
    const part = await upload.uploadPart(partNumber, value, options);
    return { partNumber: part.partNumber, etag: part.etag };
  }

  /** Complete a multipart upload. */
  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: StorageUploadedPart[]
  ): Promise<StorageObjectMetadata> {
    const upload = this.bucket.resumeMultipartUpload(this.scopedKey(key), uploadId);
    const obj = await upload.complete(parts);
    return this.toMetadata(obj);
  }

  /** Abort a multipart upload. */
  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    const upload = this.bucket.resumeMultipartUpload(this.scopedKey(key), uploadId);
    await upload.abort();
  }
}
