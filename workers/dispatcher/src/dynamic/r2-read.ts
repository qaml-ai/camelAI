type DynamicR2ReadOperation = 'bundle' | 'migrated_secrets' | 'hex_routing_marker' | 'cutover_pointer';
type R2RetryKind = 'internal' | 'unavailable' | 'network' | 'http_5xx';

const RETRY_DELAYS_MS = [50, 150] as const;
// Starts after the initial failure and includes both backoff and subsequent reads.
const RETRY_BUDGET_MS = 500;

function retryKind(error: unknown): R2RetryKind | undefined {
  if (!error || typeof error !== 'object') return;
  const { name, message, code, status, statusCode } = error as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
  };
  if (name === 'AbortError') return;
  const detail = typeof message === 'string' ? message : '';
  const httpStatus = String(status ?? statusCode ?? /^(?:(?:get|head):\s*)?(?:HTTP(?: status)?\s+|status\s+)([45]\d\d)\b/i.exec(detail)?.[1]);
  if (/^(?:401|403|404)$/.test(httpStatus)) return;

  // R2 Workers bindings append service error codes to the message. A known
  // permanent code must win over generic transport hints in the error.
  const r2Code = /\((\d{5,6})\)\s*$/.exec(detail)?.[1] ?? String(code ?? '');
  if (r2Code === '10001') return 'internal';
  if (r2Code === '10043') return 'unavailable';
  if (r2Code === '10054') return 'network';
  if (/^\d{5,6}$/.test(r2Code)) return;

  if (/^4\d\d$/.test(httpStatus)) return;
  if (/^5\d\d$/.test(httpStatus)) return 'http_5xx';
  if (/^(?:(?:get|head):\s*)?(?:we encountered an )?internal (?:server )?error\b/i.test(detail)) return 'internal';
  if (/^(?:(?:get|head):\s*)?service (?:temporarily )?unavailable\b/i.test(detail)) return 'unavailable';
  if (name === 'NetworkError' || /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN)$/.test(String(code))) {
    return 'network';
  }
  if (/^(?:(?:get|head):\s*)?(?:network (?:error|connection lost)|connection (?:reset|closed)|socket hang up)\b/i.test(detail)) {
    return 'network';
  }
}

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function readWithinRetryBudget<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const pending = Promise.resolve().then(() => {
    signal.throwIfAborted();
    return read();
  }).then((result) => {
    // R2 get/head cannot be canceled. Release a body that arrives after we stopped waiting.
    if (signal.aborted && result && typeof result === 'object' && 'body' in result && result.body instanceof ReadableStream) {
      void result.body.cancel().catch(() => {});
    }
    return result;
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function retryDynamicR2Read<T>(
  read: () => Promise<T>,
  { operation, signal }: { operation: DynamicR2ReadOperation; signal?: AbortSignal },
): Promise<T> {
  signal?.throwIfAborted();
  let originalError: unknown;
  let retrySignal: AbortSignal | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return retrySignal ? await readWithinRetryBudget(read, retrySignal) : await read();
      } catch (error) {
        if (attempt === 1) originalError = error;
        const kind = retryKind(error);
        const baseDelayMs = RETRY_DELAYS_MS[attempt - 1];
        if (kind && baseDelayMs !== undefined && !signal?.aborted && !retrySignal?.aborted) {
          if (!retrySignal) {
            const deadline = new AbortController();
            deadlineTimer = setTimeout(() => deadline.abort(), RETRY_BUDGET_MS);
            retrySignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
          }
          const delayMs = Math.round(baseDelayMs * (0.8 + Math.random() * 0.4));
          await waitForRetry(delayMs, retrySignal);
          if (!retrySignal.aborted) {
            console.warn({ event: 'dynamic_r2_read_retry', operation, errorKind: kind, attempt: attempt + 1, delayMs });
            continue;
          }
        }
        const errorKind = signal?.aborted ? 'aborted' : retrySignal?.aborted ? 'deadline' : kind ?? 'permanent';
        console.error({ event: 'dynamic_r2_read_failed', operation, errorKind, attempt });
        throw originalError;
      }
    }
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
  }
}
