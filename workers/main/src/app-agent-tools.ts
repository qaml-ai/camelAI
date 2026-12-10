import { bytesToBase64 } from './base64-codec';

export const APP_AGENT_TOOLS_PATH = '/__camelai/agent-tools';
export const AGENT_TOOL_IDENTITY_HEADER = 'x-camelai-agent-identity';
export const APP_AGENT_RESERVED_CONTEXT_KEYS = ['org', 'workspace', 'app', 'key', 'billing', 'thread'];

export interface AgentToolIdentity {
  agent: string;
  subject: string | null;
  actor: string | null;
  context: Record<string, unknown>;
  runId: string | null;
  toolCallId: string | null;
  approval: { input: string; by: Record<string, unknown>; at: number } | null;
  origin: Record<string, unknown> | null;
}

export function encodeAgentToolIdentity(identity: AgentToolIdentity): string {
  const bytes = new TextEncoder().encode(JSON.stringify(identity));
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Read the dispatcher header using only Web APIs so generated apps can mirror this decoder. */
export function decodeAgentToolIdentity(header: string | null): AgentToolIdentity | null {
  if (!header || !/^[A-Za-z0-9_-]+$/.test(header)) return null;
  try {
    const binary = atob(header.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    const identity = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!identity || typeof identity.agent !== 'string' || !identity.agent) return null;
    if (!identity.context || typeof identity.context !== 'object' || Array.isArray(identity.context)) return null;
    const optional = [identity.subject, identity.actor, identity.runId, identity.toolCallId];
    if (!optional.every(value => value === null || typeof value === 'string')) return null;
    if (![identity.approval, identity.origin].every(value => value == null || (typeof value === 'object' && !Array.isArray(value)))) return null;
    return { ...identity, approval: identity.approval ?? null, origin: identity.origin ?? null };
  } catch {
    return null;
  }
}
