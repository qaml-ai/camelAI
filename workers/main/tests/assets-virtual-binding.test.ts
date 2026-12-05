import { describe, expect, it, vi } from "vitest";
import { AssetsVirtualBinding } from "../src/assets-virtual-binding.js";
import {
  selfhostAssetObjectKey,
  selfhostAssetsKey,
  type SelfhostAssetsRecord,
} from "../src/selfhost-assets-registry.js";

function makeBinding(
  record: SelfhostAssetsRecord | null,
  objects: Record<string, string> = {},
  retryTransientRead = false,
) {
  const kvGet = vi.fn(async (key: string) =>
    record && key === selfhostAssetsKey(record.appId) ? JSON.stringify(record) : null,
  );
  const r2Get = vi.fn(async (key: string) => {
    if (!(key in objects)) return null;
    const text = objects[key]!;
    return {
      body: new Response(text).body,
      httpEtag: '"etag-1"',
      httpMetadata: { contentType: "text/plain" },
    } as unknown as R2ObjectBody;
  });

  const service = new AssetsVirtualBinding(
    { props: { appId: record?.appId ?? "app-1", retryTransientRead } } as unknown as ExecutionContext,
    {
      APP_KV: { get: kvGet } as unknown as KVNamespace,
      R2_BUCKET: { get: r2Get } as unknown as R2Bucket,
    },
  );
  return { service, kvGet, r2Get };
}

describe("AssetsVirtualBinding", () => {
  it.each(["https://app.example/%E0%A4%A", "https://app.example/%ZZ", "https://app.example/assets/%2"])(
    "returns HTTP 400 for malformed percent-encoded pathname %s",
    async (badUrl) => {
      const { service, kvGet, r2Get } = makeBinding({
        schemaVersion: 1,
        appId: "app-1",
        createdAt: "2026-01-01T00:00:00.000Z",
        manifest: { "index.html": { hash: "abc", contentType: "text/html" } },
      });

      const response = await service.fetch(new Request(badUrl));

      expect(response.status).toBe(400);
      expect(kvGet).not.toHaveBeenCalled();
      expect(r2Get).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: "serves valid percent-encoded asset paths", retryTransientRead: false, expectedReads: 1 },
    { name: "serves an asset after a transient dispatcher R2 failure", retryTransientRead: true, expectedReads: 2 },
  ])("$name", async ({ retryTransientRead, expectedReads }) => {
    const hash = "hash-hello";
    const objectKey = selfhostAssetObjectKey("app-1", hash);
    const { service, r2Get } = makeBinding(
      {
        schemaVersion: 1,
        appId: "app-1",
        createdAt: "2026-01-01T00:00:00.000Z",
        manifest: {
          "hello world.txt": { hash, contentType: "text/plain" },
        },
      },
      { [objectKey]: "hello!" },
      retryTransientRead,
    );
    if (retryTransientRead) {
      r2Get.mockRejectedValueOnce(new Error("get: The service is temporarily unavailable. (10043)"));
    }

    const response = await service.fetch(new Request("https://app.example/hello%20world.txt"));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello!");
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(r2Get).toHaveBeenCalledTimes(expectedReads);
    expect(r2Get).toHaveBeenLastCalledWith(objectKey);
  });
});
