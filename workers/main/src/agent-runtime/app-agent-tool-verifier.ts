import { RuntimeTokenError, verifyRuntimeToken } from '@camelai/run/server';
import { APP_AGENT_RESERVED_CONTEXT_KEYS, type AgentToolIdentity } from '../app-agent-tools';
import { appAgentContextApp, parseAppAgentContextApp } from '../camelrun-app-routes';
import { base64urlDecode } from '../signed-session';
import type { Env } from '../types';
import { v2RuntimeUrl } from './runtime-api';

export interface AppAgentToolCall {
  token: string;
  url: string;
  appId: string;
  appRegistration?: string | null;
  appInstanceId?: string | null;
  orgId: string;
  workspaceId?: string;
}

export type AppAgentToolVerification =
  | { ok: true; identity: AgentToolIdentity }
  | { ok: false; reason: 'not_configured' | 'malformed_token' | 'jwks_unavailable' | 'invalid_token' | 'wrong_app' | 'wrong_org' | 'wrong_workspace' | 'wrong_app_instance' | 'stale_registration' };

const CLOCK_SKEW_SECONDS = 60;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isApproval(value: unknown): value is NonNullable<AgentToolIdentity['approval']> {
  return isObject(value) && typeof value.input === 'string' && isObject(value.by) &&
    typeof value.at === 'number' && Number.isFinite(value.at);
}

function decodeObject(segment: string): Record<string, unknown> | null {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const value: unknown = JSON.parse(decoder.decode(base64urlDecode(segment)));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

type VerifierEnv = Pick<Env, 'AGENT_RUNTIME_V2_TENANT' | 'WORKER_BASE_URL' | 'ORG'>;

export function createAppAgentToolVerifier(fetcher: typeof fetch) {
  // The SDK caches camelRun's public keys per fetch function, so this verifier keeps one fetch function for the
  // isolate's lifetime. That is the one module-level cache allowed here: it holds only public keys, refreshes them
  // every five minutes, and is the same cache serveTools keeps for /mcp/agent. Never cache them in caches.default,
  // which untrusted app code on the same zone may be able to write.
  let lastAttempt: { url: string; at: number } | undefined;
  const fetchKeys: typeof fetch = async (input, init) => {
    // The SDK timestamps only successful key loads. Bound retries during an outage as well.
    const now = Date.now();
    const url = input instanceof Request ? input.url : String(input);
    if (lastAttempt?.url === url && now - lastAttempt.at < 10_000) throw new Error('JWKS request failed');
    lastAttempt = { url, at: now };
    // Workers' fetch throws on redirect: 'error'. With 'manual', a redirect is a 3xx, which the check below refuses.
    const response = await fetcher(input, { ...init, cache: 'no-store', redirect: 'manual' });
    // Treat an HTTP failure like a network error without depending on SDK error messages.
    if (!response.ok) {
      // The SDK replaces fetch errors with a generic 503, so record the HTTP status here.
      const error = new Error(`JWKS request failed: HTTP ${response.status}`);
      console.error('[app-agent-tools] Could not read camelRun keys:', error);
      throw error;
    }
    return response;
  };

  return async (env: VerifierEnv, { token, url, appId, appInstanceId, appRegistration, orgId, workspaceId }: AppAgentToolCall): Promise<AppAgentToolVerification> => {
    const tenant = env.AGENT_RUNTIME_V2_TENANT?.trim();
    if (!tenant) return { ok: false, reason: 'not_configured' };
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) {
      return { ok: false, reason: 'malformed_token' };
    }
    const header = decodeObject(parts[0]);
    if (typeof header?.kid !== 'string' || !header.kid || !decodeObject(parts[1])) {
      return { ok: false, reason: 'malformed_token' };
    }

    const requestUrl = URL.parse(url);
    if (!requestUrl) return { ok: false, reason: 'invalid_token' };
    const audience = requestUrl.origin + requestUrl.pathname;
    const runtime = v2RuntimeUrl(env);
    let claims: Record<string, unknown>;
    try {
      ({ claims } = await verifyRuntimeToken(token, {
        runtime, issuer: runtime, tenant, audience, clockTolerance: CLOCK_SKEW_SECONDS, fetch: fetchKeys,
      }));
    } catch (error) {
      if (error instanceof RuntimeTokenError) {
        return { ok: false, reason: error.status === 503 ? 'jwks_unavailable' : 'invalid_token' };
      }
      // Every app tool call fails while the keys are unreadable, so say why. The URL and status are public.
      console.error('[app-agent-tools] Could not read camelRun keys:', error);
      return { ok: false, reason: 'jwks_unavailable' };
    }

    // Keep this route's exact audience and time bounds where the SDK is more permissive.
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const { exp } = claims;
    if (!audiences.every(value => typeof value === 'string') || !audiences.includes(audience)) {
      return { ok: false, reason: 'invalid_token' };
    }
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp + CLOCK_SKEW_SECONDS <= Math.floor(Date.now() / 1000) ||
      [claims.iat, claims.nbf].some(time => time !== undefined && (typeof time !== 'number' || !Number.isFinite(time) || time > exp))) {
      return { ok: false, reason: 'invalid_token' };
    }
    const ctx = claims.ctx;
    if (!isObject(ctx)) return { ok: false, reason: 'malformed_token' };
    if (!appId || typeof ctx.app !== 'string' || parseAppAgentContextApp(ctx.app).appId !== appId) return { ok: false, reason: 'wrong_app' };
    if (!orgId || ctx.org !== orgId) return { ok: false, reason: 'wrong_org' };
    if (workspaceId !== undefined && (typeof workspaceId !== 'string' || !workspaceId || ctx.workspace !== workspaceId)) {
      return { ok: false, reason: 'wrong_workspace' };
    }
    // Old dispatchers omit the registration. New ones send null for a legacy app.
    if (appRegistration !== undefined) {
      const org = env.ORG.get(env.ORG.idFromName(orgId));
      const info = await org.getInfo();
      const suffix = `--${info?.slug}`;
      if (!info?.slug || !appId.endsWith(suffix) || appId.length === suffix.length) return { ok: false, reason: 'wrong_app' };
      const row = await org.getWorkerScript(appId.slice(0, -suffix.length));
      if (!row || (row.app_instance_id ?? null) !== appRegistration) return { ok: false, reason: 'stale_registration' };
    }
    if (ctx.app !== appAgentContextApp(appId, appInstanceId)) return { ok: false, reason: 'wrong_app_instance' };
    if (typeof ctx.key !== 'string' || !ctx.key || typeof claims.agent !== 'string' || !claims.agent ||
      typeof claims.sub !== 'string') return { ok: false, reason: 'malformed_token' };
    const { act, req, tcid, approval, origin } = claims;
    if ((act !== undefined && typeof act !== 'string') ||
      (req !== undefined && typeof req !== 'string') ||
      (tcid !== undefined && typeof tcid !== 'string') ||
      (approval !== undefined && !isApproval(approval)) ||
      (origin !== undefined && !isObject(origin))) return { ok: false, reason: 'malformed_token' };
    return {
      ok: true,
      identity: {
        agent: ctx.key,
        subject: claims.sub === claims.agent ? null : claims.sub,
        actor: act ?? null,
        context: Object.fromEntries(Object.entries(ctx).filter(([name]) => !APP_AGENT_RESERVED_CONTEXT_KEYS.includes(name))),
        runId: req ?? null,
        toolCallId: tcid ?? null,
        approval: approval ?? null,
        origin: origin ?? null,
      },
    };
  };
}

export const verifyAppAgentToolCall = createAppAgentToolVerifier((input, init) => fetch(input, init));
