import type { UserDO } from "./user-do";
import type { OrgDO } from "./org-do";
import type { WorkspaceDO } from "../workspace";
import type { ChatThreadDO } from "../chat-thread-do";
import type { EmailHandleDO } from "../email-handle-registry";
import type { CustomDomainHostDO } from "../custom-domain-registry";
import type { WorkspaceCronDO } from "../workspace-cron";
import type { SignupDO } from "../signup-do";

// Environment bindings needed by identity Durable Objects
export interface DOEnv {
  USER: DurableObjectNamespace<UserDO>;
  ORG: DurableObjectNamespace<OrgDO>;
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  CHAT_THREAD: DurableObjectNamespace<ChatThreadDO>;
  APP_DB?: D1Database;
  OBSERVABILITY_EVENTS?: AnalyticsEngineDataset;
  ERROR_ANALYTICS?: AnalyticsEngineDataset;
  EMAIL_TO_USER: KVNamespace;
  SIGNUP: DurableObjectNamespace<SignupDO>;
  APP_KV: KVNamespace;
  TOKEN_SIGNING_SECRET: string;
  EMAIL_HANDLE?: DurableObjectNamespace<EmailHandleDO>;
  CUSTOM_DOMAIN_HOST?: DurableObjectNamespace<CustomDomainHostDO>;
  WORKSPACE_CRON?: DurableObjectNamespace<WorkspaceCronDO>;
  WORKER_BASE_URL?: string;
  SELFHOST_AGENT_SKILLS_JSON?: string;
  INTEGRATION_SECRET_KEY?: string;
  // Integration key ring (src/lib/integration-crypto.ts): JSON kid->key secret + write kid var.
  INTEGRATION_KEYRING?: string;
  INTEGRATION_KEY_PRIMARY?: string;
  /** Mints/verifies capabilities for sensitive DO RPC methods (src/lib/do-rpc-capability.ts). */
  DO_RPC_CAPABILITY_KEY?: string;
  NOTION_CLIENT_ID?: string;
  NOTION_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_ANALYTICS_CLIENT_ID?: string;
  GOOGLE_ANALYTICS_CLIENT_SECRET?: string;
  SLACK_CLIENT_ID?: string;
  SLACK_CLIENT_SECRET?: string;
  CF_ACCOUNT_ID?: string;
  CF_DISPATCH_NAMESPACE?: string;
  /** Comma-separated org IDs or slugs exempt from camelCode daily limits. */
  CAMEL_CODE_LIMIT_EXEMPT_ORG_IDS?: string;
}
