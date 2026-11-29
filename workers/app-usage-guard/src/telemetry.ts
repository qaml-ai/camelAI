export interface ScriptUsage {
  scriptName: string;
  rowsRead: number;
  rowsWritten: number;
}

interface GraphqlResponse {
  data?: {
    viewer?: {
      accounts?: Array<{
        groups?: Array<{
          dimensions?: { namespaceId?: unknown };
          sum?: { rowsRead?: unknown; rowsWritten?: unknown };
        }>;
      }>;
    };
  } | null;
  errors?: Array<{ message?: string }> | null;
}

interface NamespaceResponse {
  success?: boolean;
  result?: { script?: unknown };
  errors?: Array<{ message?: string }>;
}

// Far more than the account's namespace count; a full page could hide usage,
// so it is an error rather than a silent undercount.
const GROUP_LIMIT = 10_000;

/**
 * Namespace → owning-script lookups are the run's weak point. The account has
 * thousands of Durable Object namespaces (one per hosted app class), every
 * cron run is a fresh isolate, and the old code resolved every namespace with
 * usage at once, in parallel, three times over (once per window): the
 * Cloudflare API answered 429 and the whole run threw — 220 of 2,040 runs in
 * 14 days — so no app was ever evaluated in those runs. The lookups now run
 * through one resolver per run: bounded concurrency, retry with backoff on
 * 429/5xx honoring Retry-After, persisted in D1 across runs (ownership never
 * changes; a deleted namespace stays null), and a namespace that still cannot
 * be resolved is reported as `unresolved` so the run evaluates every other
 * app instead of evaluating none.
 */
export const NAMESPACE_LOOKUP_CONCURRENCY = 4;
export const NAMESPACE_LOOKUP_ATTEMPTS = 4;
const NAMESPACE_LOOKUP_BACKOFF_BASE_MS = 500;
const NAMESPACE_LOOKUP_BACKOFF_MAX_MS = 20_000;

const QUERY = `query DurableObjectRows($accountTag: string!, $from: Time!, $to: Time!, $limit: uint64!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      groups: durableObjectsPeriodicGroups(
        limit: $limit
        filter: { datetimeMinute_geq: $from, datetimeMinute_lt: $to }
      ) {
        dimensions { namespaceId }
        sum { rowsRead rowsWritten }
      }
    }
  }
}`;

function finiteCounter(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export class NamespaceLookupError extends Error {
  constructor(
    readonly namespaceId: string,
    readonly status: number,
    message: string,
    readonly retryAfterMs: number | null,
  ) {
    super(`Durable Object namespace lookup failed for ${namespaceId}: ${message}`);
    this.name = "NamespaceLookupError";
  }

  /** 429 and 5xx are worth another attempt; any other 4xx is not. */
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const absolute = Date.parse(header);
  return Number.isFinite(absolute) ? Math.max(0, absolute - Date.now()) : null;
}

async function fetchNamespaceScript(input: {
  accountId: string;
  apiToken: string;
  namespaceId: string;
  fetcher: typeof fetch;
}): Promise<string | null> {
  // Call it unbound: invoking the runtime's fetch as a method of `input`
  // throws "Illegal invocation".
  const { fetcher } = input;
  const response = await fetcher(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(input.accountId)}/workers/durable_objects/namespaces/${encodeURIComponent(input.namespaceId)}`,
    { headers: { Authorization: `Bearer ${input.apiToken}` } },
  );
  if (response.status === 404) return null;
  const body = await response.json<NamespaceResponse>().catch(() => null);
  if (!response.ok || body?.success !== true) {
    const message = body?.errors?.map((error) => error.message).filter(Boolean).join("; ") || `HTTP ${response.status}`;
    throw new NamespaceLookupError(
      input.namespaceId,
      response.status,
      message,
      response.status === 429 ? parseRetryAfterMs(response.headers.get("Retry-After")) : null,
    );
  }
  return typeof body.result?.script === "string" && body.result.script.trim() ? body.result.script.trim() : null;
}

/** Durable store for namespace ownership (D1); optional so unit tests can run without one. */
export interface NamespaceOwnerStore {
  load(namespaceIds: string[]): Promise<Map<string, string | null>>;
  save(entries: Array<{ namespaceId: string; scriptName: string | null }>): Promise<void>;
}

export function d1NamespaceOwnerStore(db: D1Database): NamespaceOwnerStore {
  return {
    async load(namespaceIds) {
      const owners = new Map<string, string | null>();
      // D1 binds at most 100 parameters per statement.
      for (let index = 0; index < namespaceIds.length; index += 90) {
        const chunk = namespaceIds.slice(index, index + 90);
        const rows = await db.prepare(
          `SELECT namespace_id, script_name FROM app_usage_guard_namespace_owners WHERE namespace_id IN (${chunk.map(() => "?").join(",")})`,
        ).bind(...chunk).all<{ namespace_id: string; script_name: string | null }>();
        for (const row of rows.results) owners.set(row.namespace_id, row.script_name);
      }
      return owners;
    },
    async save(entries) {
      if (entries.length === 0) return;
      const now = Date.now();
      await db.batch(entries.map((entry) => db.prepare(
        `INSERT OR REPLACE INTO app_usage_guard_namespace_owners (namespace_id, script_name, resolved_at) VALUES (?, ?, ?)`,
      ).bind(entry.namespaceId, entry.scriptName, now)));
    },
  };
}

export interface NamespaceOwnerResolution {
  /** Resolved owners; null = the namespace no longer exists. */
  owners: Map<string, string | null>;
  /** Namespaces that could not be resolved this run, with the last error. */
  unresolved: Map<string, string>;
}

export interface NamespaceOwnerResolver {
  resolve(namespaceIds: string[]): Promise<NamespaceOwnerResolution>;
  /** API lookups made this run (cache hits excluded) and how many answered 429. */
  readonly stats: { lookups: number; rateLimited: number };
}

export function createNamespaceOwnerResolver(input: {
  accountId: string;
  apiToken: string;
  fetcher?: typeof fetch;
  store?: NamespaceOwnerStore;
  concurrency?: number;
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
}): NamespaceOwnerResolver {
  const fetcher = input.fetcher ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const concurrency = Math.max(1, input.concurrency ?? NAMESPACE_LOOKUP_CONCURRENCY);
  const attempts = Math.max(1, input.attempts ?? NAMESPACE_LOOKUP_ATTEMPTS);
  // Per-RUN memory (this object lives for one run), never module state: the
  // three windows of a run share it; the next run starts from the D1 store.
  const known = new Map<string, string | null>();
  const pending = new Map<string, Promise<string | null>>();
  const stats = { lookups: 0, rateLimited: 0 };

  const lookupWithRetry = async (namespaceId: string): Promise<string | null> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        stats.lookups += 1;
        return await fetchNamespaceScript({ accountId: input.accountId, apiToken: input.apiToken, namespaceId, fetcher });
      } catch (error) {
        if (error instanceof NamespaceLookupError && error.status === 429) stats.rateLimited += 1;
        if (!(error instanceof NamespaceLookupError) || !error.retryable || attempt >= attempts) throw error;
        const backoff = Math.min(
          NAMESPACE_LOOKUP_BACKOFF_MAX_MS,
          error.retryAfterMs ?? NAMESPACE_LOOKUP_BACKOFF_BASE_MS * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5),
        );
        await sleep(backoff);
      }
    }
  };

  return {
    stats,
    async resolve(namespaceIds) {
      const unique = [...new Set(namespaceIds)];
      const owners = new Map<string, string | null>();
      const unresolved = new Map<string, string>();

      const missing = unique.filter((id) => !known.has(id) && !pending.has(id));
      if (missing.length > 0 && input.store) {
        for (const [id, script] of await input.store.load(missing)) known.set(id, script);
      }
      const toLookup = unique.filter((id) => !known.has(id) && !pending.has(id));

      const resolvedNow: Array<{ namespaceId: string; scriptName: string | null }> = [];
      let next = 0;
      const worker = async () => {
        while (next < toLookup.length) {
          const namespaceId = toLookup[next++]!;
          const lookup = lookupWithRetry(namespaceId);
          pending.set(namespaceId, lookup);
          try {
            const script = await lookup;
            known.set(namespaceId, script);
            resolvedNow.push({ namespaceId, scriptName: script });
          } catch (error) {
            unresolved.set(namespaceId, error instanceof Error ? error.message : String(error));
          } finally {
            pending.delete(namespaceId);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, toLookup.length) }, worker));

      // Lookups another window of this run started: wait for them too.
      for (const id of unique) {
        const inFlight = pending.get(id);
        if (!inFlight) continue;
        try {
          known.set(id, await inFlight);
        } catch (error) {
          unresolved.set(id, error instanceof Error ? error.message : String(error));
        }
      }
      if (resolvedNow.length > 0 && input.store) await input.store.save(resolvedNow);

      for (const id of unique) {
        if (known.has(id)) owners.set(id, known.get(id)!);
        else if (!unresolved.has(id)) unresolved.set(id, "lookup did not complete");
      }
      return { owners, unresolved };
    },
  };
}

export interface DurableObjectRowsResult {
  runId: string | null;
  usage: ScriptUsage[];
  /** Namespaces with usage in the window whose owner could not be resolved; their rows are NOT in `usage`. */
  unresolvedNamespaces: string[];
}

/**
 * Sums Durable Object SQLite rows by owning script from the account's billing
 * analytics. Workers Observability events no longer carry row counts.
 *
 * Only the analytics query itself is fatal (no usage at all means nothing can
 * be evaluated). A namespace whose owner cannot be resolved after retries is
 * returned in `unresolvedNamespaces` and its rows are left out; the caller
 * reports it and still evaluates every app it could attribute.
 */
export async function queryDurableObjectRows(input: {
  accountId: string;
  apiToken: string;
  from: number;
  to: number;
  fetcher?: typeof fetch;
  resolver?: NamespaceOwnerResolver;
}): Promise<DurableObjectRowsResult> {
  const fetcher = input.fetcher ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const response = await fetcher("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: QUERY,
      variables: {
        accountTag: input.accountId,
        from: new Date(input.from).toISOString(),
        to: new Date(input.to).toISOString(),
        limit: GROUP_LIMIT,
      },
    }),
  });
  const body = await response.json<GraphqlResponse>().catch(() => null);
  if (!response.ok || !body?.data || body.errors?.length) {
    const message = body?.errors?.map((error) => error.message).filter(Boolean).join("; ") || `HTTP ${response.status}`;
    throw new Error(`Durable Object analytics query failed: ${message}`);
  }
  const accounts = body.data.viewer?.accounts;
  if (!accounts || accounts.length !== 1) {
    throw new Error("Durable Object analytics query returned no account");
  }
  const groups = accounts[0].groups ?? [];
  if (groups.length >= GROUP_LIMIT) {
    throw new Error(`Durable Object analytics query reached its ${GROUP_LIMIT} group limit`);
  }

  const byNamespace = new Map<string, { rowsRead: number; rowsWritten: number }>();
  for (const group of groups) {
    const namespaceId = group.dimensions?.namespaceId;
    if (typeof namespaceId !== "string" || !namespaceId) continue;
    const rowsRead = finiteCounter(group.sum?.rowsRead);
    const rowsWritten = finiteCounter(group.sum?.rowsWritten);
    if (rowsRead === 0 && rowsWritten === 0) continue;
    const usage = byNamespace.get(namespaceId) ?? { rowsRead: 0, rowsWritten: 0 };
    usage.rowsRead += rowsRead;
    usage.rowsWritten += rowsWritten;
    byNamespace.set(namespaceId, usage);
  }

  const resolver = input.resolver ?? createNamespaceOwnerResolver({ accountId: input.accountId, apiToken: input.apiToken, fetcher });
  const resolution = await resolver.resolve([...byNamespace.keys()]);

  const byScript = new Map<string, ScriptUsage>();
  for (const [namespaceId, usage] of byNamespace) {
    const scriptName = resolution.owners.get(namespaceId);
    if (!scriptName) continue;
    const total = byScript.get(scriptName) ?? { scriptName, rowsRead: 0, rowsWritten: 0 };
    total.rowsRead += usage.rowsRead;
    total.rowsWritten += usage.rowsWritten;
    byScript.set(scriptName, total);
  }

  return {
    runId: null,
    usage: [...byScript.values()],
    unresolvedNamespaces: [...resolution.unresolved.keys()].sort(),
  };
}
