import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireAuthContextMock = vi.fn();
const requireOrgAdminMock = vi.fn();
const getAuthEnvMock = vi.fn();
const getEnvMock = vi.fn();
const listOrgWorkspacesMock = vi.fn();
const orgGetModelPickerConfigMock = vi.fn();
const orgSetModelPickerConfigMock = vi.fn();
const orgGetLlmProviderConfigMock = vi.fn();
const orgGetOpenAiSubscriptionMock = vi.fn();
const workspaceGetModelPickerConfigMock = vi.fn();
const workspaceSetModelPickerConfigMock = vi.fn();

vi.mock('@/lib/auth.server', () => ({
  requireAuthContext: requireAuthContextMock,
  requireOrgAdmin: requireOrgAdminMock,
  getAuthEnv: getAuthEnvMock,
}));

vi.mock('@/lib/cloudflare.server', () => ({
  getEnv: getEnvMock,
}));

vi.mock('@/lib/auth-do', () => ({
  listOrgWorkspaces: listOrgWorkspacesMock,
}));

const { action: modelsAction, loader } = await import('@/routes/_app.settings.organization.models');

async function action(args: Parameters<typeof modelsAction>[0]) {
  const result = await modelsAction(args);
  return result instanceof Response ? result : Response.json(result.data, result.init ?? undefined);
}

function formRequest(
  fields: Record<string, string>,
  search = '?scope=ws&workspaceId=ws_123',
) {
  const formData = new FormData();
  formData.set("scopeOrgId", "org_123");
  formData.set("workspaceId", new URLSearchParams(search).get("workspaceId") ?? "");
  for (const [key, value] of Object.entries(fields)) {
    formData.set(key, value);
  }
  return new Request(
    `https://camelai.com/settings/organization/models${search}`,
    {
      method: 'POST',
      body: formData,
    },
  );
}

function loaderRequest(search = '') {
  return new Request(`https://camelai.com/settings/organization/models${search}`);
}

function providerRecord(provider: string, config = '{}') {
  return {
    provider,
    credentials_encrypted: 'encrypted',
    config,
    created_by: 'user_123',
    created_at: 1,
    updated_at: 1,
  };
}

function mockAuthContext(
  overrides: Record<string, unknown> = {},
) {
  requireAuthContextMock.mockResolvedValue({
    currentWorkspace: { id: "ws_123" },
    currentOrg: { id: 'org_123' },
    currentOrgLlmProviderConfig: null,
    user: { id: 'user_123' },
    ...overrides,
  });
}

const openAiPickerIds = [
  'deepseek-v4-auto', 'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna',
];
const openAiPickerRows = openAiPickerIds.map(id => ({ id, added_at: expect.any(Number) }));

describe('organization model settings actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthContext();
    requireOrgAdminMock.mockResolvedValue(undefined);
    getEnvMock.mockReturnValue({ DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key" });
    getAuthEnvMock.mockReturnValue({
      ORG: {
        idFromName: (id: string) => id,
        get: () => ({
          getModelPickerConfig: orgGetModelPickerConfigMock,
          setModelPickerConfig: orgSetModelPickerConfigMock,
          getLlmProviderConfig: orgGetLlmProviderConfigMock,
          getOpenAiSubscription: orgGetOpenAiSubscriptionMock,
        }),
      },
      WORKSPACE: {
        idFromName: (id: string) => id,
        get: () => ({
          getModelPickerConfig: workspaceGetModelPickerConfigMock,
          setModelPickerConfig: workspaceSetModelPickerConfigMock,
        }),
      },
    });
    listOrgWorkspacesMock.mockResolvedValue([
      {
        id: 'ws_123',
        name: 'Workspace',
        avatar: { color: 'blue', content: 'W' },
      },
    ]);
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: true,
      models: [],
      default_model: null,
    });
    orgSetModelPickerConfigMock.mockImplementation(async (config) => config);
    orgGetLlmProviderConfigMock.mockRejectedValue(
      new Error('unexpected provider config read'),
    );
    orgGetOpenAiSubscriptionMock.mockResolvedValue(null);
    workspaceGetModelPickerConfigMock.mockResolvedValue({
      use_org_defaults: true,
      use_platform_defaults: true,
      models: [],
      default_model: null,
    });
    workspaceSetModelPickerConfigMock.mockImplementation(async (config) => config);
  });

  it('applies an administrator default without freezing the platform list or changing the retained picker', async () => {
    mockAuthContext({ currentOrgLlmProviderConfig: providerRecord('bedrock', '{"aws_region":"us-east-1"}') });
    const original = {
      policy: { allow_camel_code: false }, use_platform_defaults: true,
      models: [{ id: 'sonnet', added_at: 1 }], default_model: 'sonnet',
    };
    orgGetModelPickerConfigMock.mockResolvedValue(original);
    const request = formRequest({ intent: 'setOrgDefault', model: 'opus-5.5' }, '?scope=org');
    expect((await action({ request, context: {}, params: {} } as never)).status).toBe(200);
    expect(requireOrgAdminMock).toHaveBeenCalledWith(request, {}, 'org_123');
    const policy = { allow_camel_code: false, default_model: 'opus-5.5' };
    expect(orgSetModelPickerConfigMock).toHaveBeenCalledWith(
      { ...original, policy }, { actorId: 'user_123', field: 'default_model', details: { intent: 'setOrgDefault', policy } },
    );
    expect(workspaceSetModelPickerConfigMock).not.toHaveBeenCalled();
  });

  it('disables camelCode at organization scope and clears an incompatible policy default', async () => {
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: true, models: [], default_model: null,
      policy: { default_model: 'deepseek-v4-auto' },
    });
    const request = formRequest({ intent: 'setAllowCamelCode', allowCamelCode: 'false' }, '?scope=org');
    expect((await action({ request, context: {}, params: {} } as never)).status).toBe(200);
    expect(orgSetModelPickerConfigMock).toHaveBeenCalledWith(
      { use_platform_defaults: true, models: [], default_model: null, policy: { allow_camel_code: false } },
      expect.objectContaining({ actorId: 'user_123', field: 'allow_camel_code' }),
    );
  });

  it('rejects a locked org default even when a modified form submits it', async () => {
    mockAuthContext({ currentOrg: {
      id: 'org_123', billing_status: 'inactive',
      billing_credit_purchase_total_cents: 0, billing_credit_grant_total_cents: 0,
    } });
    const request = formRequest({ intent: 'setOrgDefault', model: 'gpt-6.3-astra' }, '?scope=org');
    expect((await action({ request, context: {}, params: {} } as never)).status).toBe(400);
    expect(orgSetModelPickerConfigMock).not.toHaveBeenCalled();
  });

  it.each([
    ['setOrgDefault', 'opus-5.6', 'org'],
    ['setOrgDefault', 'fable-5.2', 'org'],
    ['setOrgDefault', 'deepseek-v4-auto', 'org'],
    ['setOrgDefault', 'opus-5.5', 'ws'],
    ['setAllowCamelCode', '', 'ws'],
    ['addModel', 'deepseek-v4-auto', 'ws'],
    ['setDefault', 'deepseek-v4-auto', 'ws'],
  ])('rejects %s for an unavailable %s or incorrect %s scope', async (intent, model, scope) => {
    mockAuthContext({ currentOrgLlmProviderConfig: providerRecord('bedrock') });
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: true, models: [], default_model: null, policy: { allow_camel_code: false },
    });
    workspaceGetModelPickerConfigMock.mockResolvedValue({
      use_org_defaults: false, use_platform_defaults: false, default_model: null,
      models: [{ id: 'deepseek-v4-auto', added_at: 1 }, { id: 'sonnet', added_at: 2 }],
    });
    const request = formRequest({ intent, model, allowCamelCode: 'true', verified_claude_models: '["opus-5.6"]' },
      `?scope=${scope}&workspaceId=ws_123`);
    expect((await action({ request, context: {}, params: {} } as never)).status).toBe(400);
    expect(orgSetModelPickerConfigMock).not.toHaveBeenCalled();
    expect(workspaceSetModelPickerConfigMock).not.toHaveBeenCalled();
  });

  it('rejects a stale organization and refuses a non-admin before any model policy writes', async () => {
    const fields = { intent: 'setAllowCamelCode', allowCamelCode: 'false' };
    const stale = formRequest({ ...fields, scopeOrgId: 'other' }, '?scope=org');
    expect((await action({ request: stale, context: {}, params: {} } as never)).status).toBe(409);
    requireOrgAdminMock.mockRejectedValueOnce(new Response(null, { status: 403 }));
    await expect(action({ request: formRequest(fields, '?scope=org'), context: {}, params: {} } as never))
      .rejects.toMatchObject({ status: 403 });
    expect(orgSetModelPickerConfigMock).not.toHaveBeenCalled();
    expect(workspaceSetModelPickerConfigMock).not.toHaveBeenCalled();
  });

  it('accepts an already-open form with the selected workspace in its action URL', async () => {
    mockAuthContext({ currentWorkspace: null });
    const request = new Request('https://camelai.com/settings/organization/models?scope=ws&workspaceId=ws_123', {
      method: 'POST',
      body: new URLSearchParams({ scopeOrgId: 'org_123', intent: 'setUseOrgDefaults', useOrgDefaults: 'false' }),
    });
    expect((await action({ request, context: {}, params: {} } as never)).status).toBe(200);
    expect(workspaceSetModelPickerConfigMock).toHaveBeenCalledWith(expect.objectContaining({ use_org_defaults: false }),
      expect.objectContaining({ details: expect.objectContaining({ workspace_id: 'ws_123' }) }));
  });

  it('seeds frozen workspace picker overrides from platform defaults when disabling org defaults', async () => {
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord('openai'),
    });
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: true,
      models: [],
      default_model: null,
    });

    const response = await action({
      request: formRequest({
        intent: 'setUseOrgDefaults',
        useOrgDefaults: 'false',
      }),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
    });
    expect(workspaceSetModelPickerConfigMock).toHaveBeenCalledWith(
      {
        use_org_defaults: false,
        use_platform_defaults: false,
        models: openAiPickerRows,
        default_model: null,
      },
      {
        actorId: 'user_123',
        details: {
          intent: 'setUseOrgDefaults',
          workspace_id: 'ws_123',
          use_org_defaults: false,
          restored_retained_list: false,
          seeded_from_org_defaults: true,
        },
      },
    );
  });

  it('does not seed retained platform-default org defaults into workspace custom snapshots', async () => {
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord('openai'),
    });
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: true,
      models: [
        { id: 'gpt-5.4', added_at: 20 },
      ],
      default_model: 'gpt-5.4',
    });

    const response = await action({
      request: formRequest({
        intent: 'setUseOrgDefaults',
        useOrgDefaults: 'false',
      }),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
    });
    expect(workspaceSetModelPickerConfigMock).toHaveBeenCalledWith(
      {
        use_org_defaults: false,
        use_platform_defaults: false,
        models: openAiPickerRows,
        default_model: null,
      },
      {
        actorId: 'user_123',
        details: {
          intent: 'setUseOrgDefaults',
          workspace_id: 'ws_123',
          use_org_defaults: false,
          restored_retained_list: false,
          seeded_from_org_defaults: true,
        },
      },
    );
  });

  it('preserves a null org default when seeding workspace overrides', async () => {
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: false,
      models: [
        { id: 'sonnet', added_at: 20 },
        { id: 'gpt-5.5', added_at: 10 },
      ],
      default_model: null,
    });

    const response = await action({
      request: formRequest({
        intent: 'setUseOrgDefaults',
        useOrgDefaults: 'false',
      }),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
    });
    expect(workspaceSetModelPickerConfigMock).toHaveBeenCalledWith(
      expect.objectContaining({
        use_org_defaults: false,
        default_model: null,
      }),
      expect.anything(),
    );
  });

  it('retains org custom lists when switching to platform defaults', async () => {
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: false,
      models: [
        { id: 'sonnet', added_at: 20 },
        { id: 'gpt-5.4', added_at: 10 },
      ],
      default_model: 'sonnet',
    });

    const response = await action({
      request: formRequest({
        intent: 'setUsePlatformDefaults',
        usePlatformDefaults: 'true',
      }, ''),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
    });
    expect(orgSetModelPickerConfigMock).toHaveBeenCalledWith(
      {
        use_platform_defaults: true,
        models: [
          { id: 'sonnet', added_at: 20 },
          { id: 'gpt-5.4', added_at: 10 },
        ],
        default_model: 'sonnet',
      },
      {
        actorId: 'user_123',
        field: 'picker',
        details: {
          intent: 'setUsePlatformDefaults',
          use_platform_defaults: true,
        },
      },
    );
  });

  it('retains provider-hidden custom rows when switching to platform defaults', async () => {
    orgGetLlmProviderConfigMock.mockResolvedValue({ provider: 'openai' });
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: false,
      models: [
        { id: 'sonnet', added_at: 20 },
        { id: 'gpt-5.5', added_at: 10 },
      ],
      default_model: 'sonnet',
    });

    const response = await action({
      request: formRequest({
        intent: 'setUsePlatformDefaults',
        usePlatformDefaults: 'true',
      }, ''),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
    });
    expect(orgSetModelPickerConfigMock).toHaveBeenCalledWith(
      {
        use_platform_defaults: true,
        models: [
          { id: 'sonnet', added_at: 20 },
          { id: 'gpt-5.5', added_at: 10 },
        ],
        default_model: 'sonnet',
      },
      expect.anything(),
    );
  });

  it('restores retained org custom lists when switching off platform defaults', async () => {
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: true,
      models: [
        { id: 'sonnet', added_at: 20 },
        { id: 'gpt-5.4', added_at: 10 },
      ],
      default_model: 'sonnet',
    });

    const response = await action({
      request: formRequest({
        intent: 'setUsePlatformDefaults',
        usePlatformDefaults: 'false',
      }, ''),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
    });
    expect(orgSetModelPickerConfigMock).toHaveBeenCalledWith(
      {
        use_platform_defaults: false,
        models: [
          { id: 'sonnet', added_at: 20 },
        ],
        default_model: 'sonnet',
      },
      {
        actorId: 'user_123',
        field: 'picker',
        details: {
          intent: 'setUsePlatformDefaults',
          use_platform_defaults: false,
        },
      },
    );
  });

  it('restores retained workspace custom lists when disabling org defaults', async () => {
    workspaceGetModelPickerConfigMock.mockResolvedValue({
      use_org_defaults: true,
      use_platform_defaults: false,
      models: [
        { id: 'sonnet', added_at: 20 },
        { id: 'gpt-5.4', added_at: 10 },
      ],
      default_model: 'sonnet',
    });

    const response = await action({
      request: formRequest({
        intent: 'setUseOrgDefaults',
        useOrgDefaults: 'false',
      }),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
    });
    expect(workspaceSetModelPickerConfigMock).toHaveBeenCalledWith(
      {
        use_org_defaults: false,
        use_platform_defaults: false,
        models: [
          { id: 'sonnet', added_at: 20 },
        ],
        default_model: 'sonnet',
      },
      {
        actorId: 'user_123',
        details: {
          intent: 'setUseOrgDefaults',
          workspace_id: 'ws_123',
          use_org_defaults: false,
          restored_retained_list: true,
          seeded_from_org_defaults: false,
        },
      },
    );
  });

  it('falls back to a fresh workspace snapshot when retained models are no longer visible', async () => {
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord('openai'),
    });
    workspaceGetModelPickerConfigMock.mockResolvedValue({
      use_org_defaults: true,
      use_platform_defaults: false,
      models: [
        { id: 'sonnet', added_at: 20 },
      ],
      default_model: 'sonnet',
    });

    const response = await action({
      request: formRequest({
        intent: 'setUseOrgDefaults',
        useOrgDefaults: 'false',
      }),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
    });
    expect(workspaceSetModelPickerConfigMock).toHaveBeenCalledWith(
      {
        use_org_defaults: false,
        use_platform_defaults: false,
        models: openAiPickerRows,
        default_model: null,
      },
      {
        actorId: 'user_123',
        details: {
          intent: 'setUseOrgDefaults',
          workspace_id: 'ws_123',
          use_org_defaults: false,
          restored_retained_list: false,
          seeded_from_org_defaults: true,
        },
      },
    );
  });

  it('rejects adding a model that is incompatible with the org provider', async () => {
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord('openai'),
    });
    workspaceGetModelPickerConfigMock.mockResolvedValue({
      use_org_defaults: false,
      use_platform_defaults: false,
      models: [{ id: 'gpt-5.4', added_at: 10 }],
      default_model: 'gpt-5.4',
    });

    const response = await action({
      request: formRequest({
        intent: 'addModel',
        model: 'deepseek-v4.1-flash',
      }),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'DeepSeek V4.1 Flash is not available for this provider',
    });
    expect(workspaceSetModelPickerConfigMock).not.toHaveBeenCalled();
  });

  it('allows OpenAI-login models alongside Anthropic BYOK credentials', async () => {
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord('anthropic'),
    });
    orgGetOpenAiSubscriptionMock.mockResolvedValue({
      account_id: 'acct_123',
    });
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: false,
      models: [{ id: 'sonnet', added_at: 10 }],
      default_model: 'sonnet',
    });

    const response = await action({
      request: formRequest({
        intent: 'addModel',
        model: 'gpt-6.1-sol',
      }, ''),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
    });
    expect(orgSetModelPickerConfigMock).toHaveBeenCalledWith(
      expect.objectContaining({
        use_platform_defaults: false,
        models: [
          { id: 'gpt-6.1-sol', added_at: expect.any(Number) },
          { id: 'sonnet', added_at: 10 },
        ],
        default_model: 'sonnet',
      }),
      expect.objectContaining({
        actorId: 'user_123',
        details: {
          intent: 'addModel',
          model: 'gpt-6.1-sol',
        },
      }),
    );
  });

  it('rejects adding retired Gemini 3.1 Pro Preview as a new picker model', async () => {
    workspaceGetModelPickerConfigMock.mockResolvedValue({
      use_org_defaults: false,
      use_platform_defaults: false,
      models: [{ id: 'gpt-5.4', added_at: 10 }],
      default_model: 'gpt-5.4',
    });

    const response = await action({
      request: formRequest({
        intent: 'addModel',
        model: 'gemini-3.1-pro-preview',
      }),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'A valid model is required',
    });
    expect(workspaceSetModelPickerConfigMock).not.toHaveBeenCalled();
  });

  it('materializes platform defaults when adding a model to an old stored list', async () => {
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord('openai'),
    });
    workspaceGetModelPickerConfigMock.mockResolvedValue({
      use_org_defaults: false,
      models: [
        { id: 'opus-5.5', added_at: 100 },
        { id: 'sonnet', added_at: 99 },
        { id: 'gpt-5.5', added_at: 98 },
        { id: 'gpt-5.4-mini', added_at: 97 },
        { id: 'gemini-3.5-flash', added_at: 96 },
        { id: 'gemini-3-flash-preview', added_at: 95 },
        { id: 'deepseek-v4-pro', added_at: 94 },
        { id: 'deepseek-v4-flash', added_at: 93 },
        { id: 'kimi-k2.6', added_at: 92 },
        { id: 'grok-4.5', added_at: 91 },
      ],
      default_model: 'sonnet',
    });

    const response = await action({
      request: formRequest({
        intent: 'addModel',
        model: 'gpt-6.1-sol',
      }),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      message: 'Added GPT-6.1 Sol to picker',
    });
    expect(workspaceSetModelPickerConfigMock).toHaveBeenCalledWith(
      {
        use_org_defaults: false,
        use_platform_defaults: false,
        models: openAiPickerRows,
        default_model: null,
      },
      {
        actorId: 'user_123',
        details: {
          intent: 'addModel',
          model: 'gpt-6.1-sol',
        },
      },
    );
  });

  it('removing a model from platform defaults creates a custom override list', async () => {
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord('openai'),
    });
    workspaceGetModelPickerConfigMock.mockResolvedValue({
      use_org_defaults: false,
      use_platform_defaults: true,
      models: [],
      default_model: null,
    });

    const response = await action({
      request: formRequest({
        intent: 'removeModel',
        model: 'gpt-6.1-sol',
      }),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
    });
    expect(workspaceSetModelPickerConfigMock).toHaveBeenCalledWith(
      {
        use_org_defaults: false,
        use_platform_defaults: false,
        models: openAiPickerRows.filter(row => row.id !== 'gpt-6.1-sol'),
        default_model: null,
      },
      {
        actorId: 'user_123',
        details: {
          intent: 'removeModel',
          model: 'gpt-6.1-sol',
        },
      },
    );
  });

  it('removes models from an explicit custom override list', async () => {
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord('openai'),
    });
    workspaceGetModelPickerConfigMock.mockResolvedValue({
      use_org_defaults: false,
      use_platform_defaults: false,
      models: [
        { id: 'gpt-6-luna', added_at: 20 },
        { id: 'gpt-6.1-sol', added_at: 10 },
      ],
      default_model: 'gpt-6.1-sol',
    });

    const response = await action({
      request: formRequest({
        intent: 'removeModel',
        model: 'gpt-6.1-sol',
      }),
      context: {},
      params: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
    });
    expect(workspaceSetModelPickerConfigMock).toHaveBeenCalledWith(
      {
        use_org_defaults: false,
        use_platform_defaults: false,
        models: [
          { id: 'gpt-6-luna', added_at: 20 },
        ],
        default_model: null,
      },
      {
        actorId: 'user_123',
        details: {
          intent: 'removeModel',
          model: 'gpt-6.1-sol',
        },
      },
    );
  });
});

describe('organization model settings loader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord('openai'),
    });
    requireOrgAdminMock.mockResolvedValue(undefined);
    getEnvMock.mockReturnValue({ DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key" });
    getAuthEnvMock.mockReturnValue({
      ORG: {
        idFromName: (id: string) => id,
        get: () => ({
          getModelPickerConfig: orgGetModelPickerConfigMock,
          getLlmProviderConfig: orgGetLlmProviderConfigMock,
          getOpenAiSubscription: orgGetOpenAiSubscriptionMock,
        }),
      },
      WORKSPACE: {
        idFromName: (id: string) => id,
        get: () => ({
          getModelPickerConfig: workspaceGetModelPickerConfigMock,
          setModelPickerConfig: workspaceSetModelPickerConfigMock,
        }),
      },
    });
    listOrgWorkspacesMock.mockResolvedValue([
      {
        id: 'ws_123',
        name: 'Workspace',
        avatar: { color: 'blue', content: 'W' },
      },
    ]);
    orgGetLlmProviderConfigMock.mockRejectedValue(
      new Error('unexpected provider config read'),
    );
    orgGetOpenAiSubscriptionMock.mockResolvedValue(null);
    workspaceGetModelPickerConfigMock.mockResolvedValue({
      use_org_defaults: true,
      models: [],
      default_model: null,
    });
  });

  it('hides provider-incompatible additional models for OpenAI BYOK orgs', async () => {
    orgGetModelPickerConfigMock.mockResolvedValue({
      models: [
        { id: 'gpt-6.1-sol', added_at: 40 },
        { id: 'gpt-5.6-terra', added_at: 35 },
        { id: 'gpt-5.5', added_at: 30 },
        { id: 'gpt-5.4', added_at: 20 },
        { id: 'gpt-5.4-mini', added_at: 10 },
      ],
      default_model: 'gpt-5.4',
    });

    const result = await loader({
      request: loaderRequest(),
      context: {},
      params: {},
    } as never);

    expect(result.config.inPicker.map((row) => row.entry.id)).toEqual(openAiPickerIds);
    expect(result.config.additional).toEqual([]);
    expect(result.config.capacity.used).toBe(openAiPickerIds.length);
    expect(result.billingAccessMode).toBe('byok');
    expect(result.showLockedModels).toBe(true);
    expect(result.billingLockedModelIds).toEqual([]);
    expect(result.hiddenLockedModels.map((entry) => entry.id)).toContain(
      'sonnet',
    );
  });

  it('does not mark retained defaults as active in platform-default settings', async () => {
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: true,
      models: [
        { id: 'gpt-5.5', added_at: 20 },
      ],
      default_model: 'gpt-5.5',
    });

    const result = await loader({
      request: loaderRequest(),
      context: {},
      params: {},
    } as never);

    expect(result.config.usePlatformDefaults).toBe(true);
    expect(result.config.inPicker.some((row) => row.entry.id === 'gpt-6-luna')).toBe(true);
    expect(result.config.inPicker.every((row) => row.isDefault === false)).toBe(true);
  });

  it('shows the synthetic custom model for custom providers with a model id', async () => {
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord(
        'custom',
        JSON.stringify({ custom_model_id: 'pi-custom-model' }),
      ),
    });
    orgGetModelPickerConfigMock.mockResolvedValue({
      models: [{ id: 'custom', added_at: 30 }],
      default_model: 'custom',
    });

    const result = await loader({
      request: loaderRequest(),
      context: {},
      params: {},
    } as never);

    expect(result.config.inPicker.map((row) => row.entry.id)).toEqual([
      'custom',
    ]);
    expect(result.config.additional).toEqual([]);
    expect(result.config.capacity).toEqual({ used: 1, max: 1 });
  });

  it('appends new visible picker models after switching to OpenAI BYOK', async () => {
    orgGetModelPickerConfigMock.mockResolvedValue({
      models: [
        { id: 'sonnet', added_at: 50 },
        { id: 'gpt-6.1-sol', added_at: 45 },
        { id: 'gpt-5.6-terra', added_at: 42 },
        { id: 'gpt-5.5', added_at: 40 },
        { id: 'deepseek-v4.1-flash', added_at: 30 },
        { id: 'gpt-5.4-mini', added_at: 20 },
      ],
      default_model: 'sonnet',
    });

    const result = await loader({
      request: loaderRequest(),
      context: {},
      params: {},
    } as never);

    expect(result.config.inPicker.map((row) => row.entry.id)).toEqual(openAiPickerIds);
    expect(result.config.additional).toEqual([]);
    expect(result.config.capacity.used).toBe(openAiPickerIds.length);
  });

  it('shows all provider-compatible Claude-family models for Anthropic BYOK orgs', async () => {
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord('anthropic'),
    });
    orgGetModelPickerConfigMock.mockResolvedValue({
      models: [
        { id: 'gpt-5.5', added_at: 60 },
        { id: 'haiku', added_at: 50 },
        { id: 'sonnet', added_at: 40 },
        { id: 'opus-5.5', added_at: 30 },
        { id: 'deepseek-v4.1-flash', added_at: 10 },
      ],
      default_model: 'gpt-5.5',
    });

    const result = await loader({
      request: loaderRequest(),
      context: {},
      params: {},
    } as never);

    expect(result.config.inPicker.map((row) => row.entry.id)).toEqual([
      'deepseek-v4-auto',
      'opus-5.5',
      'fable-5.1',
      'sonnet-5.6',
      'sonnet',
      'haiku-5.5',
    ]);
    expect(result.config.additional).toEqual([]);
    expect(result.config.capacity.used).toBe(6);
  });

  it('shows OpenAI-login models as usable with Anthropic BYOK credentials', async () => {
    mockAuthContext({
      currentOrgLlmProviderConfig: providerRecord('anthropic'),
    });
    orgGetOpenAiSubscriptionMock.mockResolvedValue({
      account_id: 'acct_123',
    });
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: true,
      models: [],
      default_model: null,
    });

    const result = await loader({
      request: loaderRequest(),
      context: {},
      params: {},
    } as never);

    expect(result.config.inPicker.map((row) => row.entry.id)).toContain(
      'gpt-6.1-sol',
    );
    expect(result.config.additional.map((entry) => entry.id)).not.toContain(
      'gpt-6.1-sol',
    );
    expect(result.hiddenLockedModels.map((entry) => entry.id)).not.toContain(
      'gpt-6.1-sol',
    );
  });

  it('returns billing lock metadata for free orgs with OpenAI login', async () => {
    mockAuthContext({
      currentOrg: {
        id: 'org_123',
        billing_status: 'inactive',
        billing_credit_purchase_total_cents: 0,
        billing_credit_grant_total_cents: 0,
      },
      currentOrgLlmProviderConfig: null,
    });
    orgGetOpenAiSubscriptionMock.mockResolvedValue({
      account_id: 'acct_123',
    });
    orgGetModelPickerConfigMock.mockResolvedValue({
      use_platform_defaults: true,
      models: [],
      default_model: null,
    });

    const result = await loader({
      request: loaderRequest(),
      context: {},
      params: {},
    } as never);

    expect(result.billingAccessMode).toBe('camel_free');
    expect(result.allowOpenAiSubscription).toBe(true);
    expect(result.showLockedModels).toBe(true);
    expect(result.billingLockedModelIds).toContain('sonnet');
    expect(result.billingLockedModelIds).not.toContain('gpt-6.1-sol');
    expect(result.hiddenLockedModels).toEqual([]);
  });

  it('suppresses locked catalog metadata for enterprise orgs', async () => {
    mockAuthContext({
      currentOrg: {
        id: 'org_123',
        billing_status: 'enterprise',
        billing_credit_purchase_total_cents: 0,
        billing_credit_grant_total_cents: 0,
      },
    });

    const result = await loader({
      request: loaderRequest(),
      context: {},
      params: {},
    } as never);

    expect(result.billingAccessMode).toBe('enterprise');
    expect(result.showLockedModels).toBe(false);
    expect(result.billingLockedModelIds).toEqual([]);
    expect(result.hiddenLockedModels).toEqual([]);
  });
});
