import { describe, expect, it, vi } from 'vitest';
import {
  R2_VIRTUAL_BUFFERED_READ_MAX_BYTES,
  R2VirtualBucket,
  r2ObjectBodyBytes,
} from '../src/r2-virtual-bucket.js';

function checksumStub(): R2Checksums {
  return {
    toJSON: () => ({}),
  } as R2Checksums;
}

function makeR2Object(
  key: string,
  value: string,
  overrides: Partial<Pick<R2ObjectBody, 'size' | 'range' | 'etag'>> = {},
): R2ObjectBody {
  const response = new Response(value, {
    headers: { 'content-type': 'application/json' },
  });
  return {
    key,
    version: 'version-1',
    size: value.length,
    ...overrides,
    etag: 'etag-1',
    httpEtag: '"etag-1"',
    checksums: checksumStub(),
    uploaded: new Date('2026-05-08T12:00:00.000Z'),
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { owner: 'test' },
    storageClass: 'Standard',
    get body() {
      return response.body as ReadableStream;
    },
    get bodyUsed() {
      return response.bodyUsed;
    },
    writeHttpMetadata(headers: Headers) {
      headers.set('content-type', 'application/json');
    },
    arrayBuffer: () => response.arrayBuffer(),
    bytes: async () => new Uint8Array(await response.arrayBuffer()),
    text: () => response.text(),
    json: <T>() => response.json() as Promise<T>,
    blob: () => response.blob(),
  } as R2ObjectBody;
}

function makeService(bucket: Partial<R2Bucket>): R2VirtualBucket {
  return new R2VirtualBucket(
    {
      props: { workspaceId: 'ws_123', bucketName: 'uploads' },
    } as unknown as ExecutionContext,
    { R2_BUCKET: bucket as R2Bucket },
  );
}

describe('R2VirtualBucket', () => {
  it('returns an R2ObjectBody-like object from get instead of a Response', async () => {
    const get = vi
      .fn()
      .mockResolvedValue(
        makeR2Object('user-data/ws_123/uploads/profile.json', '{"ok":true}'),
      );
    const service = makeService({ get });

    const result = await service.get('profile.json');

    expect(get).toHaveBeenCalledWith(
      'user-data/ws_123/uploads/profile.json',
      undefined,
    );
    expect(result).not.toBeInstanceOf(Response);
    expect(result?.key).toBe('profile.json');
    expect(result?.uploaded).toEqual(new Date('2026-05-08T12:00:00.000Z'));
    expect('text' in result!).toBe(true);
    expect(await result!.text()).toBe('{"ok":true}');
    expect(result!.bodyUsed).toBe(true);
  });

  it('supports native R2ObjectBody json and bytes readers', async () => {
    const service = makeService({
      get: vi
        .fn()
        .mockResolvedValue(
          makeR2Object('user-data/ws_123/uploads/data.json', '{"count":2}'),
        ),
    });

    const jsonResult = await service.get('data.json');
    expect(await jsonResult!.json<{ count: number }>()).toEqual({ count: 2 });

    const byteService = makeService({
      get: vi
        .fn()
        .mockResolvedValue(makeR2Object('user-data/ws_123/uploads/raw.txt', 'abc')),
    });
    const byteResult = await byteService.get('raw.txt');
    expect(Array.from(await byteResult!.bytes())).toEqual([97, 98, 99]);
  });

  it('keeps reader methods usable when the body stream is serialized separately', async () => {
    // Over RPC the `body` getter is evaluated when the result is serialized, so
    // a reader called afterwards cannot share that stream: it re-fetches the
    // same version instead of the service holding a copy of the object.
    const get = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(makeR2Object('user-data/ws_123/uploads/raw.txt', 'abc')),
      );
    const service = makeService({ get });

    const result = await service.get('raw.txt', { range: { offset: 0 } });
    expect(await new Response(result!.body).text()).toBe('abc');
    expect(await result!.text()).toBe('abc');
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenLastCalledWith('user-data/ws_123/uploads/raw.txt', {
      range: { offset: 0 },
      onlyIf: { etagMatches: 'etag-1' },
    });
  });

  it('streams the body without buffering the object in the service', async () => {
    const object = makeR2Object('user-data/ws_123/uploads/big.bin', 'payload');
    const arrayBuffer = vi.spyOn(object, 'arrayBuffer');
    const service = makeService({ get: vi.fn().mockResolvedValue(object) });

    const result = await service.get('big.bin');

    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(await new Response(result!.body).text()).toBe('payload');
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it('refuses buffering readers above the cap but still streams the body', async () => {
    const get = vi.fn().mockImplementation(() =>
      Promise.resolve(
        makeR2Object('user-data/ws_123/uploads/huge.bin', 'tiny', {
          size: R2_VIRTUAL_BUFFERED_READ_MAX_BYTES + 1,
        }),
      ),
    );
    const service = makeService({ get });

    const result = await service.get('huge.bin');
    await expect(result!.arrayBuffer()).rejects.toThrow(/Stream it with \.body/);
    await expect(result!.text()).rejects.toThrow(RangeError);
    expect(get).toHaveBeenCalledTimes(1);
    expect(await new Response(result!.body).text()).toBe('tiny');
  });

  it('allows a buffering reader on a ranged read of a large object', async () => {
    const service = makeService({
      get: vi.fn().mockResolvedValue(
        makeR2Object('user-data/ws_123/uploads/huge.bin', 'slice', {
          size: R2_VIRTUAL_BUFFERED_READ_MAX_BYTES * 4,
          range: { offset: 10, length: 5 },
        }),
      ),
    });

    const result = await service.get('huge.bin', { range: { offset: 10, length: 5 } });
    expect(await result!.text()).toBe('slice');
  });

  it('reads each result once, like a native R2ObjectBody', async () => {
    const service = makeService({
      get: vi.fn().mockImplementation(() =>
        Promise.resolve(makeR2Object('user-data/ws_123/uploads/raw.txt', 'abc')),
      ),
    });

    const result = await service.get('raw.txt');
    expect(await result!.text()).toBe('abc');
    expect(result!.bodyUsed).toBe(true);
    await expect(result!.text()).rejects.toThrow(/already been used/);
  });

  it('fails a re-read when the object changed under the reader', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(makeR2Object('user-data/ws_123/uploads/raw.txt', 'abc'))
      // onlyIf.etagMatches failed: R2 returns the metadata-only R2Object.
      .mockResolvedValueOnce({ key: 'user-data/ws_123/uploads/raw.txt', etag: 'etag-2' });
    const service = makeService({ get });

    const result = await service.get('raw.txt');
    expect(await new Response(result!.body).text()).toBe('abc');
    await expect(result!.text()).rejects.toThrow(/changed or was deleted/);
  });

  it('computes the bytes a ranged get returns', () => {
    expect(r2ObjectBodyBytes({ size: 100 })).toBe(100);
    expect(r2ObjectBodyBytes({ size: 100, range: { offset: 90 } })).toBe(10);
    expect(r2ObjectBodyBytes({ size: 100, range: { offset: 10, length: 5 } })).toBe(5);
    expect(r2ObjectBodyBytes({ size: 100, range: { offset: 98, length: 50 } })).toBe(2);
    expect(r2ObjectBodyBytes({ size: 100, range: { suffix: 7 } })).toBe(7);
    expect(r2ObjectBodyBytes({ size: 3, range: { suffix: 7 } })).toBe(3);
  });

  it('passes get options through to the backing R2 bucket', async () => {
    const get = vi.fn().mockResolvedValue(null);
    const service = makeService({ get });
    const options: R2GetOptions = {
      onlyIf: { etagMatches: 'etag-1' },
      range: { offset: 1, length: 3 },
    };

    await service.get('profile.json', options);

    expect(get).toHaveBeenCalledWith(
      'user-data/ws_123/uploads/profile.json',
      options,
    );
  });

  it('unscopes metadata returned by list', async () => {
    const service = makeService({
      list: vi.fn().mockResolvedValue({
        objects: [makeR2Object('user-data/ws_123/uploads/nested/file.txt', 'x')],
        truncated: false,
        cursor: undefined,
        delimitedPrefixes: ['user-data/ws_123/uploads/nested/'],
      }),
    });

    const result = await service.list({ prefix: 'nested/' });

    expect(result.objects[0]?.key).toBe('nested/file.txt');
    expect(result.delimitedPrefixes).toEqual(['nested/']);
  });

  it('rejects traversal keys before reaching the backing bucket', async () => {
    const get = vi.fn();
    const service = makeService({ get });

    await expect(service.get('../secret')).rejects.toThrow('path traversal');
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['../other-ws/uploads', 'foo/bar', '.', '..', ''])(
    'rejects invalid bucketName prop %j before reaching the backing bucket',
    async (badBucketName) => {
      const get = vi.fn();
      const list = vi.fn();
      const service = new R2VirtualBucket(
        {
          props: { workspaceId: 'ws_123', bucketName: badBucketName },
        } as unknown as ExecutionContext,
        { R2_BUCKET: { get, list } as unknown as R2Bucket },
      );

      await expect(service.get('file.txt')).rejects.toThrow(/Invalid app R2 bucket name/);
      await expect(service.list()).rejects.toThrow(/Invalid app R2 bucket name/);
      expect(get).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    },
  );
});
