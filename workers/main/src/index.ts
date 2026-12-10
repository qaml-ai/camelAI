import { guardPinnedRedirects } from "./helpers/pinned-redirect";
/**
 * Main camelAI Worker - Composition Root
 *
 * Routes:
 * - /api/auth/:provider → User OAuth (Google, GitHub)
 * - /api/integrations/slack/* → Slack OAuth
 * - /api/integrations/slack/events → Slack Events API webhook
 * - /api/integrations/telegram/webhook → Telegram Bot API webhook
 * - email() → Workspace email ingress (Cloudflare Email Routing)
 * - * → React Router SSR
 */

import { createRequestHandler } from 'react-router';
import { DurableObject } from 'cloudflare:workers';
import type { Env, Route } from './types.js';
import {
  createRequestObservabilityContext,
  normalizePathForObservability,
  recordErrorEvent,
} from './observability.js';
import { handleSlackEventsDeadLetterQueue, handleSlackEventsQueue } from './slack-events-queue.js';
import type { AppScreenshotJob } from './screenshot-queue.js';
import type { SlackEventQueueMessage } from './slack-types.js';
import type { DiscordEventQueueMessage } from './discord-types.js';
import {
  handleDiscordEventsDeadLetterQueue,
  handleDiscordEventsQueue,
} from './discord-events-queue.js';

// Route handlers
import { handleAdminMcp } from './routes/admin-mcp.js';
import { handleScanLoginAdmin, SCAN_LOGIN_ADMIN_PATH } from './routes/scan-login-admin.js';
import { handleScanLoginDoor, mintScanLoginToken, revokeScanLoginToken, scanLoginAppOrigin } from './routes/scan-login-door.js';
import { createScanLoginAccount, listScanLoginAccounts, removeScanLoginAccount } from './scan-login-account.js';
import { SCAN_LOGIN_PATH } from './scan-login-handoff.js';
import { handleAgentMcp } from './routes/agent-mcp.js';
import { handleAgentRuntimeEvents } from './routes/agent-runtime-events.js';
import { handleAgentRuntimeV2Events } from './routes/agent-runtime-v2-events.js';
import { handleOAuthStart, handleOAuthCallback } from './routes/oauth.js';
import {
  handleSlackOAuthStart,
  handleSlackOAuthCallback,
  handleSlackEvents,
  handleTelegramWebhook,
  handleNotionOAuthStart,
  handleNotionOAuthCallback,
  handleSalesforceOAuthStart,
  handleSalesforceOAuthCallback,
  handleRemoteMcpOAuthStart,
  handleRemoteMcpOAuthCallback,
  handleGoogleAnalyticsOAuthStart,
  handleGoogleAnalyticsOAuthCallback,
} from './routes/integrations.js';
import {
  handleDiscordOAuthCallback,
  handleDiscordOAuthStart,
} from './routes/discord-integrations.js';
import { handleWorkspaceStatusStream } from './routes/status-stream.js';
import { handleOAuthMetadata, handleResourceMetadata } from './routes/well-known.js';
import { handleStripeWebhook } from './routes/billing.js';
import { handleWorkerAuth } from './routes/worker-auth.js';
import { text } from './helpers/response.js';
import { withLegacySessionCookieUpgrade } from './cookies.js';
import { guardFraming, rejectCrossOriginMutation } from './browser-request-security.js';

// Re-exports for wrangler
export {
  AdminJsExecDoBinding,
  AdminJsExecRuntimeBinding,
} from './routes/admin-mcp.js';
export { ChatThreadDO } from './chat-thread-do.js';
export { CodeModeToolsBinding } from './code-mode-tools.js';
export { UserDO, OrgDO } from './auth.js';
export { EmailHandleDO } from './email-handle-registry.js';
export { CustomDomainHostDO } from './custom-domain-registry.js';
export { SignupDO } from './signup-do.js';
export {
  SlackTeamRegistryDO,
  TelegramRegistryDO,
} from './channel-registries.js';
export { WorkspaceDO } from './workspace.js';
export { WorkspaceCronDO } from './workspace-cron.js';
export { WorkerLogsDO, EphemeralWorkerLogsDO } from './worker-logs-do.js';
export { R2VirtualBucket } from './r2-virtual-bucket.js';
export { KVVirtualNamespace } from './kv-virtual-namespace.js';
export { AssetsVirtualBinding } from './assets-virtual-binding.js';
export { DataProxyService } from './data-proxy-service.js';
export { WarehouseService } from './warehouse-service.js';
export { AnalysisService, AnalysisAppService } from './analysis-service.js';
export { AIVirtualBinding } from './ai-virtual-binding.js';
export { ConnectionsService } from './connections-service.js';
export {
  DeterministicAutomationWorkflow,
  DynamicWorkflowBinding,
} from './deterministic-automation-workflow.js';
export { CamelRunAppService } from './camelrun-app-service.js';
export { CamelAiService } from './camelai-service.js';
export { DynamicServiceBroker } from './dynamic-service-broker.js';
export { SecureFetchBinding } from './secure-fetch-service.js';
export { AppScreenshotBinding } from './app-screenshot-binding.js';
export { AppBrowserBinding } from './app-browser-binding.js';
export { WorkspaceFilesystemDO } from './workspace-filesystem-do.js';
export {
  AnalysisConnectionsGateway,
  AnalysisContainer,
  AnalysisEgress,
} from './analysis-container.js';
export { ProjectBuildContainer } from './project-build-container.js';
export { DbQueryContainer } from './db-query-container.js';
// Native containers' R2 bucket mounts (sandbox-mounts.ts: S3Mount) send each storage
// request to this entrypoint, which signs it; the container never sees the key.
export { S3Gateway } from '@cloudflare/sandbox';

// Compatibility shim for deployed migration histories that contain the retired
// Cloudflare Sandbox SDK experiment. Projects are DO+R2 backed now.
export class CloudflareSandbox extends DurableObject<Env> {}

// The Sandbox SDK 0.12 classes, unbound. Cloudflare refuses a deleted_classes
// migration while the live version still binds the class, so these are deleted
// by the next deploy, after this one has moved the bindings off them.
export class ProjectBuildSandbox extends DurableObject<Env> {}
export class DbQuerySandbox extends DurableObject<Env> {}
export class AnalysisSandbox extends DurableObject<Env> {}

// Compatibility shim for deployed migration histories that introduced the
// old Think-based migration planning Durable Object. The legacy workspace
// migration feature has since been removed; this no-op class remains only so
// deployed Durable Object migration histories continue to resolve.
export class MigrationPlanningAgent extends DurableObject<Env> {}

// Extend React Router's AppLoadContext
declare module 'react-router' {
  export interface AppLoadContext {
    cloudflare: { env: Env; ctx: ExecutionContext };
  }
}

let adminApiModulePromise: Promise<typeof import('./routes/admin/index.js')> | undefined;
let emailIngressModulePromise: Promise<typeof import('./email-ingress.js')> | undefined;
let screenshotQueueModulePromise: Promise<typeof import('./screenshot-queue.js')> | undefined;

function loadCachedModule<T>(
  getCurrent: () => Promise<T> | undefined,
  setCurrent: (promise: Promise<T> | undefined) => void,
  loader: () => Promise<T>
): Promise<T> {
  const current = getCurrent();
  if (current) return current;

  const promise = loader().catch((error) => {
    if (getCurrent() === promise) {
      setCurrent(undefined);
    }
    throw error;
  });

  setCurrent(promise);
  return promise;
}

function loadAdminApiModule() {
  return loadCachedModule(
    () => adminApiModulePromise,
    (promise) => {
      adminApiModulePromise = promise;
    },
    () => import('./routes/admin/index.js')
  );
}

function loadEmailIngressModule() {
  return loadCachedModule(
    () => emailIngressModulePromise,
    (promise) => {
      emailIngressModulePromise = promise;
    },
    () => import('./email-ingress.js')
  );
}

function loadScreenshotQueueModule() {
  return loadCachedModule(
    () => screenshotQueueModulePromise,
    (promise) => {
      screenshotQueueModulePromise = promise;
    },
    () => import('./screenshot-queue.js')
  );
}

// =============================================================================
// Route Table
// =============================================================================

const routes: Route[] = [
  // OAuth-protected remote MCP server for the admin API.
  // This must run before the ADMIN_API_KEY admin REST wrapper because it also
  // uses Bearer tokens.
  {
    method: 'ALL',
    path: /^\/api\/admin\/mcp$/,
    handler: handleAdminMcp,
  },
  {
    method: 'GET',
    path: /^\/api\/admin\/oauth$/,
    handler: handleOAuthMetadata,
  },
  {
    method: 'GET',
    path: /^\/api\/admin\/oauth\/\.well-known\/oauth-authorization-server$/,
    handler: handleOAuthMetadata,
  },

  // Admin REST API (ADMIN_API_KEY auth; returns null to fall through to React Router for session-auth routes)
  {
    method: 'ALL',
    path: /^\/api\/admin\//,
    handler: async (context) => (await loadAdminApiModule()).handleAdminApi(context),
  },

  // MCP tools for the hosted agent runtime (runtime identity-token auth)
  { method: 'ALL', path: /^\/mcp\/agent$/, handler: handleAgentMcp },
  { method: 'ALL', path: /^\/mcp\/agent\/v2$/, handler: (context) => handleAgentMcp(context, 'v2') },
  // The runtime's webhook events: runs, inputs and usage (Standard Webhooks signature)
  { method: 'POST', path: /^\/agent-runtime\/events$/, handler: handleAgentRuntimeEvents },
  { method: 'POST', path: /^\/agent-runtime\/events\/v2$/, handler: handleAgentRuntimeV2Events },

  // Stripe billing webhook
  { method: 'POST', path: /^\/api\/billing\/stripe\/webhook$/, handler: handleStripeWebhook },

  // OAuth discovery (well-known paths can't be React Router routes)
  { method: 'GET', path: /^\/\.well-known\/oauth-authorization-server(\/.*)?$/, handler: handleOAuthMetadata },
  { method: 'GET', path: /^\/\.well-known\/oauth-protected-resource(\/.*)?$/, handler: handleResourceMetadata },

  // User OAuth
  { method: 'GET', path: /^\/api\/auth\/(google|github)$/, handler: handleOAuthStart },
  { method: 'GET', path: /^\/api\/auth\/(google|github)\/callback$/, handler: handleOAuthCallback },

  // Worker auth (cross-domain auth for private workers)
  { method: 'GET', path: /^\/auth\/worker$/, handler: handleWorkerAuth },

  // Integration OAuth
  { method: 'GET', path: /^\/api\/integrations\/slack\/oauth$/, handler: handleSlackOAuthStart },
  { method: 'GET', path: /^\/api\/integrations\/slack\/callback$/, handler: handleSlackOAuthCallback },
  { method: 'GET', path: /^\/api\/integrations\/discord\/oauth$/, handler: handleDiscordOAuthStart },
  { method: 'GET', path: /^\/api\/integrations\/discord\/callback$/, handler: handleDiscordOAuthCallback },
  { method: 'POST', path: /^\/api\/integrations\/slack\/events$/, handler: handleSlackEvents },
  { method: 'POST', path: /^\/api\/integrations\/telegram\/webhook$/, handler: handleTelegramWebhook },
  { method: 'GET', path: /^\/api\/integrations\/notion\/oauth$/, handler: handleNotionOAuthStart },
  { method: 'GET', path: /^\/api\/integrations\/notion\/callback$/, handler: handleNotionOAuthCallback },
  { method: 'GET', path: /^\/api\/integrations\/salesforce\/oauth$/, handler: handleSalesforceOAuthStart },
  { method: 'GET', path: /^\/api\/integrations\/salesforce\/callback$/, handler: handleSalesforceOAuthCallback },
  { method: 'GET', path: /^\/api\/integrations\/google_analytics\/oauth$/, handler: handleGoogleAnalyticsOAuthStart },
  { method: 'GET', path: /^\/api\/integrations\/google_analytics\/callback$/, handler: handleGoogleAnalyticsOAuthCallback },
  { method: 'GET', path: /^\/api\/integrations\/remote_mcp\/oauth$/, handler: handleRemoteMcpOAuthStart },
  { method: 'GET', path: /^\/api\/integrations\/remote_mcp\/callback$/, handler: handleRemoteMcpOAuthCallback },

  // Retired in-DO /agents/* routes return 404 instead of falling through to the SPA shell.
  { method: 'ALL', path: /^\/agents\//, handler: async () => text('Not Found', 404) },

  // Workspace thread-status SSE stream (replaces the status WebSocket).
  { method: 'GET', path: /^\/api\/workspaces\/([^/]+)\/status\/stream$/, handler: handleWorkspaceStatusStream },
];

// =============================================================================
// React Router Handler (hoisted to module scope)
// =============================================================================

// @ts-expect-error - virtual module provided by @react-router/dev
const reactRouterHandler = createRequestHandler(
  () => import('virtual:react-router/server-build'),
  import.meta.env.MODE
);

// =============================================================================
// Main Router
// =============================================================================

export default {
  // Every response, React Router documents and error pages included, refuses
  // framing by other origins unless it sandboxes itself (see guardFraming).
  fetch: guardFraming(guardPinnedRedirects(async (req: Request, env: Env, ctx: ExecutionContext): Promise<Response> => {
    const url = new URL(req.url);
    // Keep credential-bearing endpoints out of application request instrumentation.
    if (url.pathname === SCAN_LOGIN_PATH) return handleScanLoginDoor(req, env);
    if (url.pathname === SCAN_LOGIN_ADMIN_PATH) {
      const token = env.SCAN_LOGIN_ADMIN_TOKEN?.trim();
      const adminToken = url.origin !== scanLoginAppOrigin(env) ||
        token === env.ADMIN_API_KEY?.trim() || token === env.TOKEN_SIGNING_SECRET?.trim() ||
        token === env.SCAN_LOGIN_SECRET?.trim() ? undefined : token;
      return handleScanLoginAdmin(req, adminToken, {
        listAccounts: () => listScanLoginAccounts(env),
        createAccount: (name) => createScanLoginAccount(env, name),
        removeAccount: (name) => removeScanLoginAccount(env, name),
        mintToken: () => mintScanLoginToken(env),
        revokeToken: (hashPrefix) => revokeScanLoginToken(env, hashPrefix),
      });
    }
    const startedAt = Date.now();
    const method = req.method;
    const normalizedPath = normalizePathForObservability(url.pathname);
    const obsCtx = createRequestObservabilityContext(req);
    // Only explicitly marked routes accept upgrades: chat. Other upgrade paths,
    // including retired workspace status and log-tail sockets, remain 404s.
    const isWebSocket = req.headers.get('Upgrade') === 'websocket';

    const dispatch = async (): Promise<Response> => {
      for (const route of routes) {
        if (isWebSocket && !route.websocket) continue;
        if (route.websocket && !isWebSocket) continue;
        if (route.method !== 'ALL' && route.method !== method) continue;

        const match = url.pathname.match(route.path);
        if (!match) continue;

        const result = await route.handler({ req, env, ctx, url, match });
        if (result !== null) return result;
      }

      if (isWebSocket) {
        return new Response('Not Found', { status: 404 });
      }

      const originError = rejectCrossOriginMutation(req);
      if (originError) return originError;
      return reactRouterHandler(req, { cloudflare: { env, ctx } });
    };

    try {
      const response = await withLegacySessionCookieUpgrade(
        req,
        await dispatch(),
        env.TOKEN_SIGNING_SECRET,
      );
      if (response.status >= 500) {
        const durationMs = Date.now() - startedAt;
        recordErrorEvent(env, {
          event: 'http_5xx',
          component: 'main_router',
          operation: `${method} ${normalizedPath}`,
          status: String(response.status),
          route: normalizedPath,
          method,
          path: normalizedPath,
          requestId: obsCtx.requestId,
          statusCode: response.status,
          durationMs,
          error: new Error(`HTTP ${response.status} on ${method} ${normalizedPath}`),
        });
        console.error(JSON.stringify({
          event: 'http_5xx',
          status: response.status,
          method,
          path: normalizedPath,
          requestId: obsCtx.requestId,
          durationMs,
        }));
      }
      return response;
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      recordErrorEvent(env, {
        event: 'http_unhandled_exception',
        component: 'main_router',
        operation: `${method} ${normalizedPath}`,
        status: '500',
        route: normalizedPath,
        method,
        path: normalizedPath,
        requestId: obsCtx.requestId,
        statusCode: 500,
        durationMs,
        error,
      });
      console.error('[main_router] unhandled exception', {
        method,
        path: normalizedPath,
        requestId: obsCtx.requestId,
        durationMs,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  })),

  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    await (await loadEmailIngressModule()).handleWorkspaceEmailIngress(message, env);
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const { handleD1MirrorCron } = await import('./d1-mirror-cron.js');
    await handleD1MirrorCron(env, controller.scheduledTime);
    try {
      // No-op unless INTEGRATION_KEY_RESEAL_ENABLED=1 and a job is running.
      const { handleIntegrationKeyResealCron } = await import('./integration-key-reseal.js');
      await handleIntegrationKeyResealCron(env);
    } catch (error) {
      console.error('[scheduled] integration key reseal cron failed:', error);
    }
    try {
      const { handleAppQuotaAlertsCron } = await import('./app-quota-alerts.js');
      await handleAppQuotaAlertsCron(env, controller.scheduledTime);
    } catch (error) {
      console.error('[scheduled] app quota alerts cron failed:', error);
    }
  },

  async queue(
    batch: MessageBatch<AppScreenshotJob | SlackEventQueueMessage | DiscordEventQueueMessage>,
    env: Env,
  ): Promise<void> {
    if (batch.queue.startsWith('chiridion-app-screenshots')) {
      return (await loadScreenshotQueueModule()).handleScreenshotQueue(
        batch as MessageBatch<AppScreenshotJob>,
        env
      );
    }
    if (batch.queue.startsWith('chiridion-app-slack-events-dlq')) {
      return handleSlackEventsDeadLetterQueue(batch as MessageBatch<SlackEventQueueMessage>, env);
    }
    if (batch.queue.startsWith('chiridion-app-slack-events')) {
      return handleSlackEventsQueue(batch as MessageBatch<SlackEventQueueMessage>, env);
    }
    if (batch.queue.startsWith('chiridion-app-discord-events-dlq')) {
      return handleDiscordEventsDeadLetterQueue(
        batch as MessageBatch<DiscordEventQueueMessage>,
        env,
      );
    }
    if (batch.queue.startsWith('chiridion-app-discord-events')) {
      return handleDiscordEventsQueue(
        batch as MessageBatch<DiscordEventQueueMessage>,
        env,
      );
    }

    console.warn('[queue] unhandled queue batch', { queue: batch.queue, size: batch.messages.length });
    batch.ackAll();
  },
} satisfies ExportedHandler<Env>;
