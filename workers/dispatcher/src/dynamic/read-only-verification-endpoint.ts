import { disposeRpcResource, forwardRpcResult, type RpcStreamForwardScope } from '../../../main/src/rpc-result';
import type { TenantObjectSupervisorDO } from './supervisor-do';
import { MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER, verifyMigrationSignature } from './migration-protocol';
import { isReadOnlyVerificationApp, readOnlyVerificationScope, type ReadOnlyVerificationIdentity } from './read-only-verification-auth';

interface ReadOnlyVerificationEnv {
  READ_ONLY_VERIFICATION_STAGING?: boolean;
  MIGRATION_HMAC_SECRET?: string;
  TOKEN_SIGNING_SECRET?: string;
  STAGING_READ_ONLY_VERIFICATION_HMAC_SECRET?: string;
  TENANT_DO_SUPERVISOR?: DurableObjectNamespace<TenantObjectSupervisorDO>;
}

function reply(body: Record<string, unknown>, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...extraHeaders } });
}

/** Called before public routing for every method on the reserved endpoint. */
export async function handleReadOnlyVerification(request: Request, env: ReadOnlyVerificationEnv,
  scope: RpcStreamForwardScope): Promise<Response> {
  if (request.method !== 'GET') return reply({ ok: false, errorCode: 'READ_ONLY_METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET' });
  const params = new URL(request.url).searchParams;
  const fields = ['dispatchScriptName', 'className', 'objectId', 'sourceHexId'] as const;
  if (fields.some((field) => params.getAll(field).length !== 1) ||
      [...params.keys()].some((field) => !fields.includes(field as typeof fields[number]))) {
    return reply({ ok: false, errorCode: 'READ_ONLY_IDENTITY_INVALID' }, 400);
  }
  const identity: ReadOnlyVerificationIdentity = {
    dispatchScriptName: params.get('dispatchScriptName')!, className: params.get('className')!,
    objectId: params.get('objectId')!, sourceHexId: params.get('sourceHexId')!,
  };
  if (!/^[A-Za-z0-9_-]+--[A-Za-z0-9_-]+$/.test(identity.dispatchScriptName) ||
      !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(identity.className) ||
      !identity.objectId || identity.objectId.length > 256 || [...identity.objectId].some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127) ||
      !/^[0-9a-f]{64}$/.test(identity.sourceHexId)) {
    return reply({ ok: false, errorCode: 'READ_ONLY_IDENTITY_INVALID' }, 400);
  }
  const secret = env.READ_ONLY_VERIFICATION_STAGING === true
    ? env.STAGING_READ_ONLY_VERIFICATION_HMAC_SECRET?.trim()
    : env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
  const valid = secret && await verifyMigrationSignature(secret, readOnlyVerificationScope(identity),
    request.headers.get(MIGRATION_SIG_HEADER), request.headers.get(MIGRATION_TS_HEADER));
  if (!valid) return reply({ ok: false, errorCode: 'READ_ONLY_FORBIDDEN' }, 403);
  if (!isReadOnlyVerificationApp(identity.dispatchScriptName, env.READ_ONLY_VERIFICATION_STAGING) || !env.TENANT_DO_SUPERVISOR) {
    return reply({ ok: false, errorCode: 'READ_ONLY_DESTINATION_NOT_VERIFIABLE' }, 409);
  }
  const supervisorKey = `${identity.dispatchScriptName}:${identity.className}:${identity.objectId}`;
  let stub: DurableObjectStub<TenantObjectSupervisorDO> | undefined;
  try {
    stub = env.TENANT_DO_SUPERVISOR.get(env.TENANT_DO_SUPERVISOR.idFromName(supervisorKey));
    const result = await forwardRpcResult(scope, stub.getReadOnlySqlSnapshot(identity));
    return reply({ ok: true, ...result });
  } catch {
    // Never echo tenant, storage, capability, or HMAC error text into logs/replies.
    return reply({ ok: false, errorCode: 'READ_ONLY_DESTINATION_NOT_VERIFIABLE' }, 409);
  } finally { disposeRpcResource(stub); }
}
