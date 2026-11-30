import { WorkerEntrypoint } from "cloudflare:workers";

interface KVVirtualNamespaceEnv {
  APP_KV: KVNamespace;
}

interface KVVirtualNamespaceProps {
  workspaceId: string;
  appId: string;
  namespaceId: string;
}

type KVGetType = "text" | "json" | "arrayBuffer" | "stream";
type KVGetOptions = KVNamespaceGetOptions<KVGetType> | KVGetType;

const USER_KV_PREFIX = "selfhost:user-kv";

function getType(options?: KVGetOptions): KVGetType {
  if (typeof options === "string") return options;
  return options?.type ?? "text";
}

async function normalizePutValue(
  value: string | ArrayBuffer | ArrayBufferView | ReadableStream | null | Blob,
): Promise<string | ArrayBuffer | ArrayBufferView> {
  if (value === null) return "";
  if (typeof value === "string") return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;
  if (value instanceof Blob) return value.arrayBuffer();
  return new Response(value).arrayBuffer();
}

function kvScopedKey(props: KVVirtualNamespaceProps, key: string): string {
  if (!key) throw new Error("KV key must not be empty");
  return `${USER_KV_PREFIX}/${props.workspaceId}/${props.appId}/${props.namespaceId}/${key}`;
}

function kvScopedPrefix(props: KVVirtualNamespaceProps, prefix = ""): string {
  return `${USER_KV_PREFIX}/${props.workspaceId}/${props.appId}/${props.namespaceId}/${prefix}`;
}

function kvUnscopedKey(props: KVVirtualNamespaceProps, key: string): string {
  const prefix = `${USER_KV_PREFIX}/${props.workspaceId}/${props.appId}/${props.namespaceId}/`;
  return key.startsWith(prefix) ? key.slice(prefix.length) : key;
}

/**
 * IMPORTANT: Keep all internal helpers module-scoped (never prototype methods
 * or getters, even TypeScript `private` ones) because Workers RPC exposes
 * every method and getter on a `WorkerEntrypoint` prototype.
 */
export class KVVirtualNamespace extends WorkerEntrypoint<KVVirtualNamespaceEnv, KVVirtualNamespaceProps> {
  async get(key: string, options?: KVGetOptions): Promise<unknown> {
    const type = getType(options);
    return (this.env.APP_KV as any).get(kvScopedKey(this.ctx.props, key), type);
  }

  async getWithMetadata<Metadata = unknown>(
    key: string,
    options?: KVGetOptions,
  ): Promise<KVNamespaceGetWithMetadataResult<unknown, Metadata>> {
    const type = getType(options);
    return (this.env.APP_KV as any).getWithMetadata(kvScopedKey(this.ctx.props, key), type);
  }

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream | null | Blob,
    options?: KVNamespacePutOptions,
  ): Promise<void> {
    await this.env.APP_KV.put(
      kvScopedKey(this.ctx.props, key),
      await normalizePutValue(value),
      options,
    );
  }

  async delete(keys: string | string[]): Promise<void> {
    if (Array.isArray(keys)) {
      await Promise.all(keys.map((key) => this.env.APP_KV.delete(kvScopedKey(this.ctx.props, key))));
      return;
    }
    await this.env.APP_KV.delete(kvScopedKey(this.ctx.props, keys));
  }

  async list<Metadata = unknown>(
    options?: KVNamespaceListOptions,
  ): Promise<KVNamespaceListResult<Metadata>> {
    const prefix = kvScopedPrefix(this.ctx.props, options?.prefix);
    const result = await this.env.APP_KV.list<Metadata>({
      ...options,
      prefix,
    });
    return {
      ...result,
      keys: result.keys.map((key) => ({
        ...key,
        name: kvUnscopedKey(this.ctx.props, key.name),
      })),
    };
  }
}
