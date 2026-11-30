import { WorkerEntrypoint, env as cloudflareEnv } from 'cloudflare:workers';
import type { CodeModeToolsProps } from './code-mode-tools.js';
import {
  buildWorkspaceAppHostIndex,
  performSecureFetch,
  SECURE_FETCH_REDIRECT_HEADER,
  type SecureFetchEnv,
  type WorkspaceAppHostIndex,
} from './secure-fetch.js';

export type SecureFetchBindingProps = Pick<CodeModeToolsProps, 'orgId' | 'workspaceId'>;

const secureFetchHostIndexes = new WeakMap<SecureFetchBinding, Promise<WorkspaceAppHostIndex>>();

function getSecureFetchHostIndex(
  binding: SecureFetchBinding,
  env: SecureFetchEnv,
  context: SecureFetchBindingProps,
): Promise<WorkspaceAppHostIndex> {
  let hostIndexPromise = secureFetchHostIndexes.get(binding);
  if (!hostIndexPromise) {
    hostIndexPromise = buildWorkspaceAppHostIndex(env, context);
    secureFetchHostIndexes.set(binding, hostIndexPromise);
  }
  return hostIndexPromise;
}

function resolveSecureFetchEnv(env: SecureFetchEnv): SecureFetchEnv {
  const dispatcher = env.DISPATCHER ?? (cloudflareEnv as SecureFetchEnv).DISPATCHER;
  return dispatcher ? { ...env, DISPATCHER: dispatcher } : env;
}

/**
 * Virtual binding used by js_exec and deterministic automations to fetch
 * workspace deployed apps through the dispatcher worker RPC service binding.
 *
 * IMPORTANT: Keep all internal helpers module-scoped (never prototype methods
 * or getters, even TypeScript `private` ones) because Workers RPC exposes
 * every method and getter on a `WorkerEntrypoint` prototype.
 */
export class SecureFetchBinding extends WorkerEntrypoint<
  SecureFetchEnv,
  SecureFetchBindingProps
> {
  async fetch(request: Request): Promise<Response> {
    // The HTTP binding handler always receives a manual-mode Request. The
    // caller's desired mode travels separately and stays inside the binding.
    const headers = new Headers(request.headers);
    const redirect = headers.get(SECURE_FETCH_REDIRECT_HEADER) === 'follow' ? 'follow' : 'manual';
    headers.delete(SECURE_FETCH_REDIRECT_HEADER);
    const context = this.ctx.props;
    return performSecureFetch(resolveSecureFetchEnv(this.env), context, request, { headers, redirect }, {
      getHostIndex: () => getSecureFetchHostIndex(this, this.env, context),
    });
  }
}
