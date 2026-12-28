import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { encryptCredentials } from '../../../src/lib/integration-crypto';
import { stringifyStoredLlmProviderConfig } from '../../../src/lib/llm-provider-config';
import { createThread, getWorkspaceModelPickerState, updateThreadModel } from '../../../src/lib/chat-do.server';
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

  it('uses the verified org policy for web defaults and rejects stale workspace selections', async () => {
    const context = buildContext(testEnv) as never;
    const { userId } = await createUser(testEnv, testEmail(), 'password123', 'Bedrock User');
    const { org, defaultWorkspaceId: workspaceId } = await createOrg(testEnv, 'Bedrock Org', userId);
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
    const workspace = testEnv.WORKSPACE.get(testEnv.WORKSPACE.idFromName(workspaceId));
    const encrypted = await encryptCredentials(
      { bearer_token: 'bedrock-test-key' }, testEnv.INTEGRATION_SECRET_KEY ?? 'test-secret',
    );
    await orgStub.setLlmProviderConfig('bedrock', encrypted,
      stringifyStoredLlmProviderConfig({ aws_region: 'us-east-1' }), userId);
    const before = await createThread(context, workspaceId, 'Existing chat', userId);
    expect(before.model).toBe('gpt-5.6-terra-bedrock');
    await workspace.setModelPickerConfig({
      use_org_defaults: false, use_platform_defaults: false, default_model: 'deepseek-v4-auto',
      models: [
        { id: 'deepseek-v4-auto', added_at: 1 }, { id: 'gpt-5.6-terra-bedrock', added_at: 2 },
        { id: 'opus-5.5', added_at: 3 }, { id: 'opus-5.6', added_at: 4 },
        { id: 'gpt-6.3-astra-bedrock', added_at: 5 },
      ],
    });
    await orgStub.setModelPickerConfig({
      use_platform_defaults: true, models: [], default_model: null,
      policy: { allow_camel_code: false, default_model: 'opus-5.5' },
    });
    const state = await getWorkspaceModelPickerState(context, workspaceId);
    expect(state?.allowedThreadModels.slice().sort()).toEqual(['gpt-5.6-terra-bedrock', 'gpt-6.3-astra-bedrock', 'opus-5.5']);
    const chat = await createThread(context, workspaceId, 'New chat', userId);
    expect(chat.model).toBe('opus-5.5');
    expect((await orgStub.getThread(before.id))?.model).toBe('gpt-5.6-terra-bedrock');
    for (const model of ['deepseek-v4-auto', 'opus-5.6', 'gpt-6.3-astra', 'sonnet-5.6'] as const) {
      await expect(createThread(context, workspaceId, 'Invalid', userId, undefined, model))
        .rejects.toThrow('Invalid thread model');
      await expect(updateThreadModel(context, chat.id, model, workspaceId)).rejects.toThrow('Invalid thread model');
    }
    expect((await orgStub.getThread(chat.id))?.model).toBe('opus-5.5');
    expect((await updateThreadModel(context, chat.id, 'gpt-6.3-astra-bedrock', workspaceId))?.model)
      .toBe('gpt-6.3-astra-bedrock');
  });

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
