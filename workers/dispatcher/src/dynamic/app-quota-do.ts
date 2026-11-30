/**
 * Per-app daily row counter. One instance per dispatchScriptName. Supervisor shards
 * report usage deltas in batches and get back the app-level verdict.
 *
 * Cost: the in-memory totals are authoritative while the instance is alive and are
 * persisted (one KV row) at most once per APP_QUOTA_PERSIST_INTERVAL_MS, or when the
 * app flips to "over". Eviction can lose at most that window of deltas (fail-soft).
 */

import { DurableObject } from 'cloudflare:workers';
import type { AppQuotaTier } from '../../../main/src/dynamic-worker-registry';
import { APP_USAGE_ALERT_USD_PER_DAY, checkAppQuota, currentUtcDayBucket, QUOTA_LIMIT_FIELDS, emitTierQuotaTrip, observedQuotaLimitsForTier, canonicalQuotaLimit, quotaLimitEnforced, type TierQuotaTripInput, type AppTierQuotaEnv, type AppQuotaVerdict } from './quota-policy';

export const APP_QUOTA_STATE_KEY = 'app_quota:v1';
export const APP_QUOTA_PERSIST_INTERVAL_MS = 300_000;

interface AppQuotaState {
  day: number;
  rowsRead: number;
  rowsWritten: number;
  /** UTC day the $ alert already fired for (persisted, so eviction cannot re-fire it). */
  alertedDay?: number;
}

export class AppQuotaDO extends DurableObject<AppTierQuotaEnv> {
  private state?: AppQuotaState;
  private lastPersistAt = 0;
  private wasOver = false;
  private wasRunaway = false;

  async report(input: { tier: AppQuotaTier; rowsRead: number; rowsWritten: number; now?: number; dispatchScriptName?: string; orgSlug?: string }): Promise<AppQuotaVerdict> {
    const now = input.now ?? Date.now();
    const day = currentUtcDayBucket(now);
    if (!this.state) {
      const stored = await this.ctx.storage.get<AppQuotaState>(APP_QUOTA_STATE_KEY);
      this.state = stored ?? { day, rowsRead: 0, rowsWritten: 0 };
    }
    // A prior-day report may arrive after a newer shard already advanced the day.
    // Never roll the aggregate back or count old usage against the new allowance.
    if (this.state.day > day) return checkAppQuota({ ...input, ...this.state }, this.env);
    let dirty = false;
    if (this.state.day !== day) {
      this.state = { day, rowsRead: 0, rowsWritten: 0 };
      this.wasOver = false;
      this.wasRunaway = false;
      dirty = true;
    }
    const read = Math.max(0, Math.floor(input.rowsRead) || 0);
    const written = Math.max(0, Math.floor(input.rowsWritten) || 0);
    if (read > 0 || written > 0) {
      this.state.rowsRead += read;
      this.state.rowsWritten += written;
      dirty = true;
    }
    const verdict = checkAppQuota({ ...input, ...this.state }, this.env);
    let alerted = false;
    if ((verdict.costUsd ?? 0) >= APP_USAGE_ALERT_USD_PER_DAY && this.state.alertedDay !== day) {
      this.state.alertedDay = day;
      verdict.alertNew = true;
      alerted = true;
    }
    if ((dirty || alerted) && (alerted || verdict.over !== this.wasOver || Boolean(verdict.runaway) !== this.wasRunaway || now - this.lastPersistAt >= APP_QUOTA_PERSIST_INTERVAL_MS)) {
      this.wasOver = verdict.over;
      this.wasRunaway = Boolean(verdict.runaway);
      this.lastPersistAt = now;
      await this.ctx.storage.put(APP_QUOTA_STATE_KEY, this.state);
    }
    return verdict;
  }

  /** One durable observation per app/limit/day, shared by every shard and caller. */
  async recordQuotaTrip(input: TierQuotaTripInput): Promise<void> {
    if (!Object.hasOwn(QUOTA_LIMIT_FIELDS, canonicalQuotaLimit(input.reason)) || input.reason === 'alarm_interval' || !observedQuotaLimitsForTier(input.quotaTier, this.env, input.dispatchScriptName, input.orgSlug)) return;
    const reason = canonicalQuotaLimit(input.reason);
    const enforced = quotaLimitEnforced(reason, this.env);
    if (!enforced) {
      const day = currentUtcDayBucket();
      const key = 'quota_would_block:v1';
      const stored = this.ctx.storage.kv.get<{ day: number; reasons: string[] }>(key);
      const state = stored?.day === day ? stored : { day, reasons: [] };
      const observationKey = `${input.scope ?? 'shard'}:${reason}`;
      if (state.reasons.includes(observationKey)) return;
      state.reasons.push(observationKey);
      this.ctx.storage.kv.put(key, state);
    }
    emitTierQuotaTrip(this.env.APP_USAGE_AE, input, enforced ? 'enforced' : 'would_block');
  }
}
