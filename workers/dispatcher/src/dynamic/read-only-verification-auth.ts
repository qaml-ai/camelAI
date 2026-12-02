import { signMigrationRequest } from './migration-protocol';

export interface ReadOnlyVerificationIdentity {
  dispatchScriptName: string;
  className: string;
  objectId: string;
  sourceHexId: string;
}

export const READ_ONLY_VERIFICATION_PATH = '/__chiridion_migrate/verify-read';
/** The staging fixture is separate from the two production opt-ins. */
export function isReadOnlyVerificationApp(app: string, staging?: boolean): boolean {
  if (staging === true) return app === 'dyn-verifier-fixture--verifyv2';
  return app === 'accounts-by-state--gmie6a' || app === 'po-ack-validator--gmie6a';
}

export function readOnlyVerificationScope(identity: ReadOnlyVerificationIdentity): string {
  return `verify-read:${identity.dispatchScriptName}:${identity.className}:${identity.objectId}:${identity.sourceHexId}`;
}

/** The tenant isolate receives only an app-scoped capability, never the master key. */
export async function deriveReadOnlySnapshotCapability(secret: string, app: string, staging?: boolean): Promise<string> {
  if (!secret || !isReadOnlyVerificationApp(app, staging)) throw new Error('READ_ONLY_DESTINATION_NOT_VERIFIABLE');
  return signMigrationRequest(secret, `verify-read-capability:${app}`, 0);
}
