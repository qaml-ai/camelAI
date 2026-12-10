import { WorkerEntrypoint } from "cloudflare:workers";

interface KVVirtualNamespaceEnv {
  APP_KV: KVNamespace;
}

interface KVVirtualNamespaceProps {
  workspaceId: string;
  appId: string;
  appInstanceId?: string | null;
  namespaceId: string;
}

type KVGetType = "text" | "json" | "arrayBuffer" | "stream";
type KVGetOptions = KVNamespaceGetOptions<KVGetType> | KVGetType;

export function appKvPrefix(workspaceId: string, appId: string, appInstanceId?: unknown): string {
  const base = `selfhost:user-kv/${workspaceId}/${appId}`;
  if (appInstanceId == null || appInstanceId === "") return `${base}/`;
  if (typeof appInstanceId !== "string" || /[^A-Za-z0-9-]/.test(appInstanceId)) {
    throw new Error("Invalid KV app instance ID");
  }
  return `${base}@${appInstanceId}/`;
}

// Only the registry can supply the instance, including its absence on legacy apps.
export function kvBindingProps(stored: Record<string, unknown>, appInstanceId?: string): Record<string, unknown> {
  const props = { ...stored };
  if (appInstanceId == null || appInstanceId === "") delete props.appInstanceId;
  else props.appInstanceId = appInstanceId;
  return props;
}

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

function kvNamespacePrefix(props: KVVirtualNamespaceProps): string {
  return `${appKvPrefix(props.workspaceId, props.appId, props.appInstanceId)}${props.namespaceId}/`;
}

function kvScopedKey(props: KVVirtualNamespaceProps, key: string): string {
  if (!key) throw new Error("KV key must not be empty");
  return kvNamespacePrefix(props) + key;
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
    const prefix = kvNamespacePrefix(this.ctx.props);
    const result = await this.env.APP_KV.list<Metadata>({
      ...options,
      prefix: prefix + (options?.prefix ?? ""),
    });
    return {
      ...result,
      keys: result.keys.map((key) => ({
        ...key,
        name: key.name.startsWith(prefix) ? key.name.slice(prefix.length) : key.name,
      })),
    };
  }
}
