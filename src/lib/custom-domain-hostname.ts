export function normalizeCustomDomainHostname(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '');
}

export function isValidCustomHostname(hostname: string): boolean {
  return hostname.length <= 253 &&
    !hostname.endsWith('.camelai.app') && !hostname.endsWith('.camelai.dev') &&
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(hostname);
}

export interface CustomDomainOwner {
  orgId: string;
  workspaceId: string;
  scriptName: string;
  appInstanceId: string | null;
}

export function sameCustomDomainOwner(record: CustomDomainOwner, owner: CustomDomainOwner): boolean {
  return record.orgId === owner.orgId && record.workspaceId === owner.workspaceId &&
    record.scriptName === owner.scriptName &&
    (record.appInstanceId === null || record.appInstanceId === owner.appInstanceId);
}
