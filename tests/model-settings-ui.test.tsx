import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MODEL_CATALOG } from '@/lib/model-catalog';
import OrganizationModelsPage from '@/routes/_app.settings.organization.models';

const loaderDataMock = vi.hoisted(() => vi.fn());
const fetcherSubmitMock = vi.hoisted(() => vi.fn());
const fetcherFormDataMock = vi.hoisted(() =>
  vi.fn((): FormData | null => null),
);
const navigateMock = vi.hoisted(() => vi.fn());

vi.mock('react-router', () => ({
  redirect: vi.fn((url: string) => new Response(null, {
    status: 302,
    headers: { Location: url },
  })),
  useFetcher: () => ({
    state: 'idle',
    data: null,
    formData: fetcherFormDataMock(),
    submit: fetcherSubmitMock,
  }),
  useLoaderData: () => loaderDataMock(),
  useLocation: () => ({
    pathname: '/settings/organization/models',
    search: '?scope=ws&workspaceId=ws_123',
  }),
  useNavigate: () => navigateMock,
  Link: ({ to, children }: { to: string; children: ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock('@/lib/auth.server', () => ({
  requireAuthContext: vi.fn(),
  requireOrgAdmin: vi.fn(),
  getAuthEnv: vi.fn(),
}));

vi.mock('@/lib/auth-do', () => ({
  listOrgWorkspaces: vi.fn(),
}));

vi.mock('@/lib/cloudflare.server', () => ({
  getEnv: vi.fn(),
}));

vi.mock('@/components/model-logo', () => ({
  ModelLogo: ({ model }: { model: string }) => (
    <span aria-hidden="true" data-testid={`model-logo-${model}`} />
  ),
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

function loaderData(overrides: Record<string, unknown> = {}) {
  return {
    orgId: 'org_123',
    scope: 'org',
    selectedWorkspaceId: null,
    workspaces: [
      {
        id: 'ws_123',
        name: 'Only Workspace',
        avatarColor: '#2563eb',
        avatarContent: 'O',
        hasCustomConfig: false,
      },
    ],
    useOrgDefaults: false,
    allowOpenAiSubscription: false,
    billingAccessMode: 'subscription',
    billingStatus: 'active',
    showLockedModels: true,
    billingLockedModelIds: [],
    hiddenLockedModels: [],
    config: {
      usePlatformDefaults: true,
      inPicker: [
        {
          entry: MODEL_CATALOG.sonnet,
          addedAt: 1,
          isDefault: true,
        },
      ],
      additional: [],
      capacity: { used: 1, max: 10 },
    },
    ...overrides,
  };
}

describe('organization model settings UI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetcherFormDataMock.mockReturnValue(null);
  });

  it('submits the organization-wide camelCode setting against the rendered organization', () => {
    loaderDataMock.mockReturnValue(loaderData({ allowCamelCode: true }));
    render(<OrganizationModelsPage />);
    fireEvent.click(screen.getByRole('switch', { name: 'Allow camelCode across workspaces' }));
    expect(fetcherSubmitMock).toHaveBeenCalledWith({
      scopeOrgId: 'org_123', intent: 'setAllowCamelCode', allowCamelCode: 'false',
    }, { method: 'post', action: '?scope=org' });
  });

  it('sets Opus 5.5 across workspaces without switching to a custom list', async () => {
    loaderDataMock.mockReturnValue(loaderData({
      billingAccessMode: 'enterprise',
      config: {
        usePlatformDefaults: true,
        inPicker: [
          { entry: MODEL_CATALOG['gpt-5.6-terra-bedrock'], addedAt: 1, isDefault: false },
          { entry: MODEL_CATALOG['opus-5.5'], addedAt: 2, isDefault: false },
        ],
        additional: [], capacity: { used: 2, max: 2 },
      },
    }));
    render(<OrganizationModelsPage />);
    fireEvent.keyDown(screen.getByLabelText('New chats across workspaces'), { key: 'Enter' });
    fireEvent.keyDown(await screen.findByRole('option', { name: 'Opus 5.5' }), { key: 'Enter' });
    expect(fetcherSubmitMock).toHaveBeenCalledExactlyOnceWith({
      scopeOrgId: 'org_123', intent: 'setOrgDefault', model: 'opus-5.5',
    }, { method: 'post', action: '?scope=org' });
  });

  it('keeps organization policy controls out of workspace settings', () => {
    loaderDataMock.mockReturnValue(loaderData({ scope: 'ws', selectedWorkspaceId: 'ws_123', allowCamelCode: false }));
    render(<OrganizationModelsPage />);
    expect(screen.queryByLabelText('Allow camelCode across workspaces')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('New chats across workspaces')).not.toBeInTheDocument();
  });

  it('hides the workspace-scope entrypoint for a single-workspace org', () => {
    loaderDataMock.mockReturnValue(loaderData());

    render(<OrganizationModelsPage />);

    expect(screen.queryByText('Org default')).not.toBeInTheDocument();
    expect(screen.queryByText('Only Workspace')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(
      screen.queryByText('Use org defaults for this workspace'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText('Use platform model defaults'),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('tab', { name: 'camelAI defaults' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Custom list' })).toBeInTheDocument();
  });

  it('shows workspace override controls for a single-workspace org', () => {
    loaderDataMock.mockReturnValue(loaderData({
      scope: 'ws',
      selectedWorkspaceId: 'ws_123',
      useOrgDefaults: true,
    }));

    render(<OrganizationModelsPage />);

    expect(screen.getByRole('tab', { name: 'Follow org' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Custom list' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(
      screen.queryByText('Use org defaults for this workspace'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Inheriting from org defaults/i),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "This workspace follows your org's setting, which is currently camelAI's default lineup.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('Org default')).not.toBeInTheDocument();
    expect(screen.queryByText('Only Workspace')).not.toBeInTheDocument();
  });

  it('submits the selected workspace and rendered organization when customizing its model list', () => {
    loaderDataMock.mockReturnValue(loaderData({ scope: 'ws', selectedWorkspaceId: 'ws_123', useOrgDefaults: true }));
    render(<OrganizationModelsPage />);
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Custom list' }), { button: 0 });
    expect(fetcherSubmitMock).toHaveBeenCalledWith({
      scopeOrgId: 'org_123', workspaceId: 'ws_123', intent: 'setUseOrgDefaults', useOrgDefaults: 'false',
    }, { method: 'post', action: '?scope=ws' });
  });

  it('renders org defaults as a read-only picker list', () => {
    loaderDataMock.mockReturnValue(loaderData());

    render(<OrganizationModelsPage />);

    expect(
      screen.getByText(
        'Kept up to date by camelAI. New models appear automatically and retired models are removed.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('In the picker')).toBeInTheDocument();
    expect(screen.getByText('default')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'remove' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'add' })).not.toBeInTheDocument();
    expect(screen.queryByText('Additional models')).not.toBeInTheDocument();
    expect(
      screen.getByText('Switch to a custom list to edit which models appear.'),
    ).toBeInTheDocument();
  });

  it('renders org custom lists with edit controls', () => {
    loaderDataMock.mockReturnValue(loaderData({
      config: {
        usePlatformDefaults: false,
        inPicker: [
          {
            entry: MODEL_CATALOG.sonnet,
            addedAt: 1,
            isDefault: true,
          },
        ],
        additional: [MODEL_CATALOG['gpt-6.1-sol']],
        capacity: { used: 1, max: 10 },
      },
    }));

    render(<OrganizationModelsPage />);

    expect(
      screen.getByText(
        "You manage this list. New models won't be added automatically.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('In your picker')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'remove' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'add' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Clear Sonnet 5.5 as default' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Additional models')).toBeInTheDocument();
  });

  it('renders an empty state when every visible model is already in the picker', () => {
    loaderDataMock.mockReturnValue(loaderData({
      config: {
        usePlatformDefaults: false,
        inPicker: [
          {
            entry: MODEL_CATALOG.sonnet,
            addedAt: 1,
            isDefault: true,
          },
        ],
        additional: [],
        capacity: { used: 1, max: 1 },
      },
    }));

    render(<OrganizationModelsPage />);

    expect(screen.getByText('Additional models')).toBeInTheDocument();
    expect(screen.getByText('0 available')).toBeInTheDocument();
    expect(
      screen.getByText('Models you remove will show up here.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'add' })).not.toBeInTheDocument();
  });


  it('describes a workspace following a custom org list', () => {
    loaderDataMock.mockReturnValue(loaderData({
      scope: 'ws',
      selectedWorkspaceId: 'ws_123',
      useOrgDefaults: true,
      config: {
        usePlatformDefaults: false,
        inPicker: [
          {
            entry: MODEL_CATALOG.sonnet,
            addedAt: 1,
            isDefault: true,
          },
          {
            entry: MODEL_CATALOG['gpt-6-luna'],
            addedAt: 2,
            isDefault: false,
          },
        ],
        additional: [MODEL_CATALOG['gpt-6.1-sol']],
        capacity: { used: 2, max: 10 },
      },
    }));

    render(<OrganizationModelsPage />);

    expect(
      screen.getByText(
        "This workspace follows your org's setting, which is currently a custom list.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('In the picker')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'remove' })).not.toBeInTheDocument();
    expect(screen.queryByText('Additional models')).not.toBeInTheDocument();
  });

  it('renders workspace custom lists with edit controls', () => {
    loaderDataMock.mockReturnValue(loaderData({
      scope: 'ws',
      selectedWorkspaceId: 'ws_123',
      useOrgDefaults: false,
      config: {
        usePlatformDefaults: false,
        inPicker: [
          {
            entry: MODEL_CATALOG.sonnet,
            addedAt: 1,
            isDefault: false,
          },
        ],
        additional: [MODEL_CATALOG['gpt-6.1-sol']],
        capacity: { used: 1, max: 10 },
      },
    }));

    render(<OrganizationModelsPage />);

    expect(
      screen.getByText(
        "This workspace has its own list. Organization-wide model policies still apply.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('In your picker')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'remove' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'add' })).toBeInTheDocument();
    expect(screen.getByText('Additional models')).toBeInTheDocument();
  });

  it('lets legacy workspace platform-default overrides freeze by removing a model', () => {
    loaderDataMock.mockReturnValue(loaderData({
      scope: 'ws',
      selectedWorkspaceId: 'ws_123',
      useOrgDefaults: false,
      config: {
        usePlatformDefaults: true,
        inPicker: [
          {
            entry: MODEL_CATALOG.sonnet,
            addedAt: 1,
            isDefault: true,
          },
        ],
        additional: [],
        capacity: { used: 1, max: 10 },
      },
    }));

    render(<OrganizationModelsPage />);

    expect(screen.getByRole('button', { name: 'remove' })).toBeEnabled();
    expect(
      screen.getByRole('button', { name: 'Clear Sonnet 5.5 as default' }),
    ).toBeDisabled();
    expect(screen.queryByText('Additional models')).not.toBeInTheDocument();
  });

  it('uses neutral follow-org copy during an optimistic workspace follow switch', () => {
    const formData = new FormData();
    formData.set('intent', 'setUseOrgDefaults');
    formData.set('useOrgDefaults', 'true');
    fetcherFormDataMock.mockReturnValue(formData);
    loaderDataMock.mockReturnValue(loaderData({
      scope: 'ws',
      selectedWorkspaceId: 'ws_123',
      useOrgDefaults: false,
      config: {
        usePlatformDefaults: false,
        inPicker: [
          {
            entry: MODEL_CATALOG.sonnet,
            addedAt: 1,
            isDefault: false,
          },
        ],
        additional: [MODEL_CATALOG['gpt-6.1-sol']],
        capacity: { used: 1, max: 10 },
      },
    }));

    render(<OrganizationModelsPage />);

    expect(
      screen.getByText("This workspace follows your org's setting."),
    ).toBeInTheDocument();
  });

  it('uses plain empty-list copy in read-only mode', () => {
    loaderDataMock.mockReturnValue(loaderData({
      config: {
        usePlatformDefaults: true,
        inPicker: [],
        additional: [],
        capacity: { used: 0, max: 10 },
      },
    }));

    render(<OrganizationModelsPage />);

    expect(screen.getByText('No models in the picker.')).toBeInTheDocument();
    expect(
      screen.queryByText('No models in the picker. Add at least one below for your team to chat.'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText('Switch to a custom list to edit which models appear.'),
    ).not.toBeInTheDocument();
  });

  it('advertises and marks billing-locked models for free orgs', () => {
    loaderDataMock.mockReturnValue(loaderData({
      billingAccessMode: 'camel_free',
      billingStatus: 'inactive',
      billingLockedModelIds: [
        'sonnet',
        'gpt-6.1-sol',
        'gemini-3.8-flash',
      ],
    }));

    const { container } = render(<OrganizationModelsPage />);

    expect(screen.getByText('Premium models are locked')).toBeInTheDocument();
    expect(
      screen.getByText(/Your org is on the free camelCode model/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'View plans' }),
    ).toHaveAttribute('href', '/settings/organization/billing');
    expect(
      screen.getByRole('link', { name: 'Add API key' }),
    ).toHaveAttribute('href', '/settings/organization/ai-provider');
    const stackedChips = container.querySelectorAll(
      'span.rounded-md.bg-background.ring-2.ring-background',
    );
    expect(stackedChips).toHaveLength(3);
    for (const chip of stackedChips) {
      expect(chip.firstElementChild).toHaveClass(
        'size-6',
        'rounded-md',
        'bg-muted/50',
      );
    }
    expect(screen.getByLabelText('Locked')).toBeInTheDocument();
  });

  it('routes past-due orgs to fix payment', () => {
    loaderDataMock.mockReturnValue(loaderData({
      billingAccessMode: 'camel_free',
      billingStatus: 'past_due',
      billingLockedModelIds: ['sonnet'],
    }));

    render(<OrganizationModelsPage />);

    expect(screen.getByText('Payment is past due')).toBeInTheDocument();
    expect(
      screen.getByText('Fix payment in Billing to restore premium models.'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Fix payment' }),
    ).toHaveAttribute('href', '/settings/organization/billing');
    expect(
      screen.queryByText(/Your org is on the free camelCode model/),
    ).not.toBeInTheDocument();
  });

  it('shows canceled orgs as free-tier orgs', () => {
    loaderDataMock.mockReturnValue(loaderData({
      billingAccessMode: 'camel_free',
      billingStatus: 'canceled',
      billingLockedModelIds: ['sonnet'],
    }));

    render(<OrganizationModelsPage />);

    expect(screen.getByText('Premium models are locked')).toBeInTheDocument();
    expect(
      screen.getByText(/Your org is on the free camelCode model/),
    ).toBeInTheDocument();
    expect(screen.queryByText('Payment is past due')).not.toBeInTheDocument();
  });

  it('shows provider-hidden models as a read-only BYOK catalog section', () => {
    loaderDataMock.mockReturnValue(loaderData({
      billingAccessMode: 'byok',
      hiddenLockedModels: [
        MODEL_CATALOG['gpt-6.1-sol'],
        MODEL_CATALOG['gemini-3.8-flash'],
      ],
    }));

    render(<OrganizationModelsPage />);

    expect(screen.getByText('Locked models')).toBeInTheDocument();
    expect(screen.getByText('GPT-6.1 Sol')).toBeInTheDocument();
    expect(screen.getByText('Gemini 3.8 Flash')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'add' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'remove' }),
    ).not.toBeInTheDocument();
  });

  it('suppresses every locked-model treatment for enterprise orgs', () => {
    loaderDataMock.mockReturnValue(loaderData({
      billingAccessMode: 'enterprise',
      showLockedModels: false,
      billingLockedModelIds: ['sonnet'],
      hiddenLockedModels: [MODEL_CATALOG['gpt-6.1-sol']],
    }));

    render(<OrganizationModelsPage />);

    expect(
      screen.queryByText('Premium models are locked'),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Locked models')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Locked')).not.toBeInTheDocument();
  });
});
