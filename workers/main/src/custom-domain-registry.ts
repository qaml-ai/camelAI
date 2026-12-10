import { DurableObject } from 'cloudflare:workers';
import type { OrgDO } from './identity/org-do';
import { normalizeCustomDomainHostname, sameCustomDomainOwner, type CustomDomainOwner } from '../../../src/lib/custom-domain-hostname';

export { normalizeCustomDomainHostname, sameCustomDomainOwner, type CustomDomainOwner };
export const CUSTOM_DOMAIN_RELEASE_HOLD_MS = 5 * 60_000;
export const CUSTOM_DOMAIN_PENDING_DELETE_MS = 5 * 60_000;
export const CUSTOM_DOMAIN_STALE_CLAIM_GRACE_MS = 10 * 60_000;

export interface CustomDomainHostRecord extends CustomDomainOwner {
  hostname: string;
  claimedAt: number;
  touchedAt: number;
  activatedAt: number | null;
  cfHostnameId: string | null;
  pendingDelete?: { nonce: string; since: number };
}

interface RegistryEnv {
  CUSTOM_DOMAIN_HOST?: DurableObjectNamespace<CustomDomainHostDO>;
}

export function customDomainHostStub(env: RegistryEnv, hostname: string) {
  if (!env.CUSTOM_DOMAIN_HOST) throw new Error('Custom domain registry is not configured');
  const canonical = normalizeCustomDomainHostname(hostname);
  if (!canonical) throw new Error('Hostname is required');
  return env.CUSTOM_DOMAIN_HOST.get(env.CUSTOM_DOMAIN_HOST.idFromName(canonical));
}

type Claim = { ok: true; record: CustomDomainHostRecord } | { ok: false; reason: 'taken' | 'pending_removal' };
type Deactivation = { status: 'deactivated'; nonce: string } | { status: 'not_owner' | 'unclaimed' };

function pendingRemoval(record: CustomDomainHostRecord | null) {
  return record?.pendingDelete && Date.now() - record.pendingDelete.since < CUSTOM_DOMAIN_PENDING_DELETE_MS;
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export class CustomDomainHostDO extends DurableObject<{ APP_KV: KVNamespace; ORG: DurableObjectNamespace<OrgDO> }> {
  private validate(hostname: string, owner: CustomDomainOwner) {
    // ctx.id.name is the idFromName() key where the runtime exposes it.
    const name = this.ctx.id.name;
    if (!nonempty(hostname) || normalizeCustomDomainHostname(hostname) !== hostname || (name !== undefined && name !== hostname)) {
      throw new Error('Expected the canonical hostname for this registry');
    }
    if (!nonempty(owner?.orgId) || !nonempty(owner.workspaceId) || !nonempty(owner.scriptName) ||
        (owner.appInstanceId !== null && !nonempty(owner.appInstanceId))) {
      throw new Error('Invalid custom domain owner');
    }
  }

  getRecord(): CustomDomainHostRecord | null {
    return this.ctx.storage.kv.get<CustomDomainHostRecord>('record') ?? null;
  }

  private async legacyOwnership(hostname: string, owner: CustomDomainOwner, checkStale = false) {
    const raw = await this.env.APP_KV.get('custom_domain_host:' + hostname);
    if (raw === null) return 'absent';
    let mapping;
    try {
      mapping = JSON.parse(raw);
    } catch {
      return 'absent';
    }
    if (!nonempty(mapping?.script_name) || !nonempty(mapping.org_slug)) return 'absent';
    try {
      let orgId: string | null = nonempty(mapping.org_id) ? mapping.org_id : null;
      if (!orgId) {
        // The app record the dispatcher would serve names its org; fall back to the slug index.
        const app = await this.env.APP_KV.get<{ org_id?: unknown }>(`script:${mapping.script_name}--${mapping.org_slug}`, 'json');
        orgId = nonempty(app?.org_id) ? app.org_id : await this.env.APP_KV.get('org_slug:' + mapping.org_slug);
        // No app record and no org: the mapping routes nowhere.
        if (checkStale && !app && !nonempty(orgId)) return 'absent';
      }
      if (orgId === owner.orgId && mapping.script_name === owner.scriptName) return 'owned';
      if (checkStale && nonempty(orgId)) {
        const org = this.env.ORG.get(this.env.ORG.idFromName(orgId));
        if (await org.rowHoldsCustomDomain(hostname, mapping.script_name) === false) return 'absent';
      }
    } catch (error) {
      // Refuse a first claim when the owner cannot be checked. Let cleanup retry a failed lookup.
      if (!checkStale) throw error;
    }
    return 'other';
  }

  private activeHold() {
    const hold = this.ctx.storage.kv.get<{ owner: CustomDomainOwner; releasedAt: number }>('hold');
    if (hold && Date.now() - hold.releasedAt >= CUSTOM_DOMAIN_RELEASE_HOLD_MS) {
      this.ctx.storage.kv.delete('hold');
      return undefined;
    }
    return hold;
  }

  private reserve(hostname: string, owner: CustomDomainOwner, checkLegacy: boolean): Promise<Claim> {
    this.validate(hostname, owner);
    // The input gate also covers remote KV I/O. A second claim, activation or
    // release cannot interleave with a legacy read or an outstanding KV write.
    return this.ctx.blockConcurrencyWhile(async (): Promise<Claim> => {
      let existing = this.getRecord();
      if (pendingRemoval(existing)) return { ok: false, reason: 'pending_removal' };
      const hold = this.activeHold();
      if (hold && hold.owner.orgId !== owner.orgId) return { ok: false, reason: 'taken' };
      if (existing && !sameCustomDomainOwner(existing, owner)) {
        if (Date.now() - (existing.touchedAt ?? existing.claimedAt) < CUSTOM_DOMAIN_STALE_CLAIM_GRACE_MS) return { ok: false, reason: 'taken' };
        try {
          const org = this.env.ORG.get(this.env.ORG.idFromName(existing.orgId));
          if (await org.holdsCustomDomain(hostname, existing)) return { ok: false, reason: 'taken' };
        } catch {
          return { ok: false, reason: 'taken' };
        }
        if (await this.legacyOwnership(hostname, existing) === 'owned') {
          await this.env.APP_KV.delete('custom_domain_host:' + hostname);
        }
        this.ctx.storage.kv.delete('record');
        existing = null;
      }
      if (!existing && checkLegacy && await this.legacyOwnership(hostname, owner, true) === 'other') {
        return { ok: false, reason: 'taken' };
      }
      const touchedAt = Date.now();
      const record = { ...owner, hostname, claimedAt: touchedAt, activatedAt: null, cfHostnameId: null,
        ...existing, appInstanceId: owner.appInstanceId, touchedAt };
      delete record.pendingDelete;
      this.ctx.storage.kv.put('record', record);
      if (hold) this.ctx.storage.kv.delete('hold');
      return { ok: true, record };
    });
  }

  claim(hostname: string, owner: CustomDomainOwner) {
    return this.reserve(hostname, owner, true);
  }

  seed(hostname: string, owner: CustomDomainOwner) {
    return this.reserve(hostname, owner, false);
  }

  activate(hostname: string, owner: CustomDomainOwner, route: { orgSlug: string; dispatchScriptName: string; cfHostnameId: string }) {
    this.validate(hostname, owner);
    if (!nonempty(route.orgSlug) || !nonempty(route.dispatchScriptName) || !nonempty(route.cfHostnameId)) {
      throw new Error('Invalid custom domain route');
    }
    return this.ctx.blockConcurrencyWhile(async () => {
      const record = this.getRecord();
      if (!record || pendingRemoval(record) || !sameCustomDomainOwner(record, owner)) return false;
      await this.env.APP_KV.put('custom_domain_host:' + hostname, JSON.stringify({
        org_id: owner.orgId, org_slug: route.orgSlug, script_name: owner.scriptName,
        dispatch_script_name: route.dispatchScriptName, workspace_id: owner.workspaceId, app_instance_id: owner.appInstanceId,
      }));
      const now = Date.now();
      delete record.pendingDelete;
      this.ctx.storage.kv.put('record', { ...record, appInstanceId: owner.appInstanceId, activatedAt: now, touchedAt: now, cfHostnameId: route.cfHostnameId });
      return true;
    });
  }

  deactivate(hostname: string, owner: CustomDomainOwner) {
    this.validate(hostname, owner);
    return this.ctx.blockConcurrencyWhile(async (): Promise<Deactivation> => {
      const record = this.getRecord();
      if (record && !sameCustomDomainOwner(record, owner)) return { status: 'not_owner' };
      if (!record) {
        const hold = this.activeHold();
        if (hold && hold.owner.orgId !== owner.orgId) return { status: 'not_owner' };
        const legacy = await this.legacyOwnership(hostname, owner);
        if (legacy === 'absent') return { status: 'unclaimed' };
        if (legacy !== 'owned') return { status: 'not_owner' };
      }
      await this.env.APP_KV.delete('custom_domain_host:' + hostname);
      const touchedAt = Date.now();
      const nonce = crypto.randomUUID();
      this.ctx.storage.kv.put('record', {
        ...owner, hostname, claimedAt: touchedAt, cfHostnameId: null, ...record,
        appInstanceId: owner.appInstanceId, activatedAt: null, touchedAt, pendingDelete: { nonce, since: touchedAt },
      });
      return { status: 'deactivated', nonce };
    });
  }

  release(hostname: string, owner: CustomDomainOwner, nonce?: string) {
    this.validate(hostname, owner);
    return this.ctx.blockConcurrencyWhile(async (): Promise<'released' | 'not_owner' | 'unclaimed'> => {
      const record = this.getRecord();
      if (nonce !== undefined && record?.pendingDelete?.nonce !== nonce) return 'not_owner';
      if (record && !sameCustomDomainOwner(record, owner)) return 'not_owner';
      if (!record) {
        const legacy = await this.legacyOwnership(hostname, owner);
        if (legacy === 'absent') return 'unclaimed';
        if (legacy !== 'owned') return 'not_owner';
      }
      await this.env.APP_KV.delete('custom_domain_host:' + hostname);
      this.ctx.storage.kv.delete('record');
      this.ctx.storage.kv.put('hold', { owner, releasedAt: Date.now() });
      return 'released';
    });
  }
}
