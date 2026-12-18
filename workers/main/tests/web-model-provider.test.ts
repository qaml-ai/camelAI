import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { encryptCredentials } from '../../../src/lib/integration-crypto';
import { stringifyStoredLlmProviderConfig } from '../../../src/lib/llm-provider-config';
import { createThread } from '../../../src/lib/chat-do.server';
import type { TestEnv } from './test-helpers';
import { createOrg, createUser } from './test-helpers';

function buildContext(testEnv: TestEnv) {
  return {
    cloudflare: {
      env: testEnv,
    },
  };
}

describe('web model provider wiring', () => {
  const testEnv = env as unknown as TestEnv;

  const testEmail = () => `test-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;

  it.each([
    ['openai', 'gpt-6-luna'],
    ['gemini', 'gemini-3.8-flash'],
  ] as const)('defaults new web threads for %s keys to %s', async (provider, model) => {
    const { userId } = await createUser(testEnv, testEmail(), 'password123', 'BYOK User');
    const { org, defaultWorkspaceId } = await createOrg(testEnv, 'BYOK Org', userId);
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));

    const encrypted = await encryptCredentials(
      { api_key: `test-${provider}-1234567890` },
      testEnv.INTEGRATION_SECRET_KEY ?? 'test-secret'
    );
    await orgStub.setLlmProviderConfig(
      provider,
      encrypted,
      stringifyStoredLlmProviderConfig({}),
      userId
    );
    const thread = await createThread(
      buildContext(testEnv) as never,
      defaultWorkspaceId,
      'BYOK thread',
      userId,
      'Reply with pong'
    );
    expect(thread.model).toBe(model);
  });

  it('creates standard hosted web threads on GPT-6 Luna and still allows explicit models', async () => {
    const { userId } = await createUser(testEnv, testEmail(), 'password123', 'Hosted User');
    const { defaultWorkspaceId } = await createOrg(testEnv, 'Hosted Org', userId);

    const thread = await createThread(
      buildContext(testEnv) as never,
      defaultWorkspaceId,
      'Hosted thread',
      userId,
      'Reply with pong'
    );
    expect(thread.model).toBe('gpt-6-luna');
    const openAiThread = await createThread(
      buildContext(testEnv) as never,
      defaultWorkspaceId,
      'Explicit OpenAI thread',
      userId,
      'Reply with pong',
      'sonnet'
    );

    expect(openAiThread.model).toBe('sonnet');
  });
});
