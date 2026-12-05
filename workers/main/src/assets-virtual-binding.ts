import { WorkerEntrypoint } from "cloudflare:workers";
import { retryDynamicR2Read } from "../../dispatcher/src/dynamic/r2-read";
import {
  normalizeSelfhostAssetPath,
  selfhostAssetObjectKey,
  selfhostAssetsKey,
  type SelfhostAssetsRecord,
} from "./selfhost-assets-registry.js";

interface AssetsVirtualBindingEnv {
  APP_KV: KVNamespace;
  R2_BUCKET: R2Bucket;
}

interface AssetsVirtualBindingProps {
  appId: string;
  retryTransientRead?: boolean;
}

function lookupAsset(
  record: SelfhostAssetsRecord,
  requestPath: string,
) {
  const path = normalizeSelfhostAssetPath(requestPath);
  return (
    record.manifest[path] ??
    record.manifest[`${path.replace(/\/+$/, "")}/index.html`]
  );
}

export class AssetsVirtualBinding extends WorkerEntrypoint<AssetsVirtualBindingEnv, AssetsVirtualBindingProps> {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const url = new URL(request.url);
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    const stored = await this.env.APP_KV.get(selfhostAssetsKey(this.ctx.props.appId));
    if (!stored) return new Response("Not Found", { status: 404 });

    const record = JSON.parse(stored) as SelfhostAssetsRecord;
    const entry = lookupAsset(record, decodedPath);
    if (!entry) return new Response("Not Found", { status: 404 });

    const objectKey = selfhostAssetObjectKey(record.appId, entry.hash);
    const object = this.ctx.props.retryTransientRead
      ? await retryDynamicR2Read(() => this.env.R2_BUCKET.get(objectKey), { operation: "asset" })
      : await this.env.R2_BUCKET.get(objectKey);
    if (!object) return new Response("Not Found", { status: 404 });

    const headers = new Headers();
    if (entry.contentType) {
      headers.set("content-type", entry.contentType);
    } else if (object.httpMetadata?.contentType) {
      headers.set("content-type", object.httpMetadata.contentType);
    }
    headers.set("etag", object.httpEtag);
    headers.set("cache-control", "public, max-age=31536000, immutable");

    return new Response(request.method === "HEAD" ? null : object.body, {
      headers,
    });
  }
}
