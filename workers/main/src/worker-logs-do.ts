/**
 * Worker Logs Durable Object
 *
 * In-memory ring buffer of recent logs per user script (and the platform
 * worker). Intentionally not persisted to SQLite: log tails are a live/debug
 * surface, and durable row storage was dominating Durable Object SQLite
 * rows-read cost under high log volume.
 *
 * Written by the user-logs-tail worker (ingestLogs) and read over RPC by the
 * admin logs page and the get-logs code-mode tool (getLogs/getStats).
 *
 * Tradeoff: buffer contents are lost when the DO is evicted with no remaining
 * state; warm getLogs/getStats still work.
 *
 * `EphemeralWorkerLogsDO` is kept as a thin alias so any older bindings that
 * still point at that class name keep working.
 */

import { DurableObject } from 'cloudflare:workers';
import type { Env } from './types.js';

export interface LogEvent {
  timestamp: number;
  level: string;
  message: string | null;
  exception: string | null;
  scriptVersion: string | null;
}

export interface LogEntry {
  id: number;
  timestamp: number;
  level: string;
  message: string | null;
  exception: string | null;
  scriptVersion: string | null;
}

export interface GetLogsOptions {
  limit?: number;
  since?: number;
}

const MAX_LOGS = 10000;
/**
 * The buffer is bounded by BYTES as well as by count. Messages and exceptions
 * arrive verbatim from the tail worker (a JSON.stringify of every console
 * argument), so a count-only bound let 10k × 50 KB entries grow one DO past
 * its memory limit — and an OOM reset drops every log of that app. Each text
 * field is truncated at ingest and the whole buffer is pruned to a byte
 * budget; the estimate is UTF-16 code units, what the heap actually holds.
 */
export const MAX_LOG_TEXT_CHARS = 8 * 1024;
export const MAX_LOG_BUFFER_BYTES = 16 * 1024 * 1024;
const LOG_TRUNCATION_MARKER = '… [truncated]';
const LOG_WRITE_WINDOW_MS = 5_000;
const MAX_LOG_WRITES_PER_WINDOW = 200;
const LOG_SAMPLING_WARNING_LEVEL = 'warn';

function createLogSamplingWarning(now: number): LogEvent {
  return {
    timestamp: now,
    level: LOG_SAMPLING_WARNING_LEVEL,
    message: `Log sampling active: dropping worker logs because write rate exceeded ${MAX_LOG_WRITES_PER_WINDOW} entries per ${LOG_WRITE_WINDOW_MS / 1000}s window.`,
    exception: null,
    scriptVersion: null,
  };
}

function truncateLogText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value.length <= MAX_LOG_TEXT_CHARS) return value;
  return value.slice(0, MAX_LOG_TEXT_CHARS - LOG_TRUNCATION_MARKER.length) + LOG_TRUNCATION_MARKER;
}

/** Heap bytes one entry holds, approximately: its two strings as UTF-16 plus a fixed overhead. */
function logEntryBytes(entry: Pick<LogEntry, 'message' | 'exception' | 'level' | 'scriptVersion'>): number {
  return (
    2 * ((entry.message?.length ?? 0) + (entry.exception?.length ?? 0) + entry.level.length + (entry.scriptVersion?.length ?? 0)) +
    64
  );
}

export class WorkerLogsDO extends DurableObject<Env> {
  private logs: LogEntry[] = [];
  private bufferBytes = 0;
  private nextId = 1;
  private lastLogAt: number | null = null;
  private writeWindowStartedAt = 0;
  private writesInWindow = 0;
  private hasWrittenSamplingWarningInWindow = false;

  /**
   * Ingest logs from the tail worker. Called via RPC.
   */
  async ingestLogs(events: LogEvent[]): Promise<void> {
    if (events.length === 0) return;

    const now = Date.now();
    let inserted = false;

    this.rotateWriteWindow(now);

    for (const event of events) {
      if (!this.canWriteEventInWindow()) {
        if (!this.hasWrittenSamplingWarningInWindow && this.tryConsumeWriteSlot()) {
          this.insertLog(createLogSamplingWarning(now));
          inserted = true;
          this.hasWrittenSamplingWarningInWindow = true;
        }
        continue;
      }

      this.tryConsumeWriteSlot();

      this.insertLog({
        timestamp: event.timestamp ?? now,
        level: event.level ?? 'log',
        message: truncateLogText(event.message),
        exception: truncateLogText(event.exception),
        scriptVersion: event.scriptVersion ?? null,
      });
      inserted = true;
    }

    if (!inserted) return;

    this.logs.sort((left, right) => {
      if (left.timestamp !== right.timestamp) {
        return left.timestamp - right.timestamp;
      }
      return left.id - right.id;
    });
    this.pruneOldLogs();
  }

  private rotateWriteWindow(now: number): void {
    if (this.writeWindowStartedAt === 0 || now - this.writeWindowStartedAt >= LOG_WRITE_WINDOW_MS) {
      this.writeWindowStartedAt = now;
      this.writesInWindow = 0;
      this.hasWrittenSamplingWarningInWindow = false;
    }
  }

  private canWriteEventInWindow(): boolean {
    const reservedSlots = this.hasWrittenSamplingWarningInWindow ? 0 : 1;
    return this.writesInWindow < MAX_LOG_WRITES_PER_WINDOW - reservedSlots;
  }

  private tryConsumeWriteSlot(): boolean {
    if (this.writesInWindow >= MAX_LOG_WRITES_PER_WINDOW) return false;
    this.writesInWindow += 1;
    return true;
  }

  private insertLog(event: LogEvent): void {
    const entry: LogEntry = {
      id: this.nextId++,
      timestamp: event.timestamp,
      level: event.level,
      message: event.message,
      exception: event.exception,
      scriptVersion: event.scriptVersion,
    };

    this.logs.push(entry);
    this.bufferBytes += logEntryBytes(entry);
    this.lastLogAt = this.lastLogAt === null ? entry.timestamp : Math.max(this.lastLogAt, entry.timestamp);
  }

  /**
   * Get recent logs for the script.
   */
  async getLogs(opts: GetLogsOptions = {}): Promise<LogEntry[]> {
    const limit = Math.min(opts.limit ?? 100, 1000);
    const since = opts.since ?? 0;
    const recent: LogEntry[] = [];

    for (let index = this.logs.length - 1; index >= 0; index -= 1) {
      const entry = this.logs[index];
      if (entry.timestamp <= since) continue;
      recent.push(entry);
      if (recent.length >= limit) break;
    }

    return recent;
  }

  /**
   * Get log statistics for the script.
   */
  async getStats(): Promise<{ logCount: number; lastLogAt: number | null; bufferBytes: number }> {
    return {
      logCount: this.logs.length,
      lastLogAt: this.lastLogAt,
      bufferBytes: this.bufferBytes,
    };
  }

  /**
   * Clear all logs for the script.
   */
  async clearLogs(): Promise<void> {
    this.logs = [];
    this.bufferBytes = 0;
    this.nextId = 1;
    this.lastLogAt = null;
  }

  /**
   * Drop oldest entries once the in-memory ring buffer is full, by count or
   * by bytes.
   */
  private pruneOldLogs(): void {
    let drop = Math.max(0, this.logs.length - MAX_LOGS);
    let bytes = this.bufferBytes;
    for (let index = 0; index < drop; index += 1) bytes -= logEntryBytes(this.logs[index]);
    while (bytes > MAX_LOG_BUFFER_BYTES && drop < this.logs.length) {
      bytes -= logEntryBytes(this.logs[drop]);
      drop += 1;
    }
    if (drop <= 0) return;
    this.logs.splice(0, drop);
    this.bufferBytes = Math.max(0, bytes);
  }
}

/**
 * Compatibility alias for older bindings / migrations that still reference the
 * ephemeral class name. Behavior matches {@link WorkerLogsDO}.
 */
export class EphemeralWorkerLogsDO extends WorkerLogsDO {}
