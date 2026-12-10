import { beforeAll, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { PromptInput, type PromptInputAutocompleteConfig } from '@/components/prompt-input';
import type { AtMentionEntity, Integration } from '@/types';
import type { WorkspaceSkillMenuItem } from '@/lib/workspace-skills';
import { projectsToMentionables } from '@/lib/mentions';

vi.mock('@/hooks/use-voice-recording', () => ({
  useVoiceRecording: () => ({
    state: 'idle',
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
    cancelRecording: vi.fn(),
    isSupported: false,
    analyser: null,
    recordingStartTime: null,
  }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
});

const connection: Integration = {
  id: 'integration-1',
  integration_type: 'postgres',
  name: 'Customers DB',
  category: 'databases',
  auth_method: 'api_key',
  config: {},
  created_by: 'user-1',
  created_at: 1,
  updated_at: 1,
  has_credentials: true,
};

const bigQueryConnection: Integration = {
  ...connection,
  id: 'integration-bigquery',
  integration_type: 'bigquery',
  name: 'Prod',
};

const project: AtMentionEntity = {
  kind: 'project',
  id: 'ca-workspace-alpha-site',
  name: 'Alpha Site',
  description: 'Marketing site rebuild',
  created_at: 2,
  updated_at: 2,
};

const lateAlphabetProject: AtMentionEntity = {
  ...project,
  id: 'ca-workspace-zebra-site',
  name: 'Zebra Site',
};

const mixedMentionables: AtMentionEntity[] = [
  { ...connection, kind: 'connection' },
  project,
];

function ControlledPromptInput({
  mentionMenuSide,
  slashMenuSide,
  skills,
  autocomplete,
  mentionables = mixedMentionables,
  onMentionAddNewClick,
  onSubmit = vi.fn(),
}: {
  mentionMenuSide?: 'top' | 'bottom';
  slashMenuSide?: 'top' | 'bottom';
  skills?: WorkspaceSkillMenuItem[];
  autocomplete?: PromptInputAutocompleteConfig;
  mentionables?: AtMentionEntity[];
  onMentionAddNewClick?: () => void;
  onSubmit?: () => void;
}) {
  const [value, setValue] = useState('');

  return (
    <PromptInput
      value={value}
      onChange={setValue}
      onSubmit={onSubmit}
      enableVoiceRecording={false}
      skills={skills}
      autocomplete={autocomplete}
      mentionables={mentionables}
      mentionMenuSide={mentionMenuSide}
      slashMenuSide={slashMenuSide}
      onMentionAddNewClick={onMentionAddNewClick}
    />
  );
}

describe('PromptInput mentions', () => {
  it('can render the mention menu below the composer', async () => {
    const user = userEvent.setup();
    render(<ControlledPromptInput mentionMenuSide="bottom" />);

    await user.type(screen.getByRole('textbox'), '@');

    expect(await screen.findByText('Customers DB')).toBeInTheDocument();
    expect(screen.getByText('Alpha Site')).toBeInTheDocument();
    expect(screen.queryByText('Projects')).not.toBeInTheDocument();
    expect(screen.queryByText('Connections')).not.toBeInTheDocument();
    expect(screen.getByText('Project')).toBeInTheDocument();
    expect(screen.getByText('PostgreSQL')).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelector('[data-slot="popover-content"]')).toHaveAttribute(
        'data-side',
        'bottom',
      );
    });
  });

  it('renders one flat interleaved list across projects and connections', async () => {
    const user = userEvent.setup();
    render(<ControlledPromptInput mentionables={[
      { ...connection, kind: 'connection' },
      lateAlphabetProject,
    ]} />);

    await user.type(screen.getByRole('textbox'), '@');

    const connectionRow = await screen.findByText('Customers DB');
    const projectRow = screen.getByText('Zebra Site');
    expect(
      connectionRow.compareDocumentPosition(projectRow) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('keeps keyboard selection aligned with the flat visual order', async () => {
    const user = userEvent.setup();
    render(<ControlledPromptInput mentionables={[
      { ...connection, kind: 'connection' },
      lateAlphabetProject,
    ]} />);

    const textbox = screen.getByRole('textbox');
    await user.type(textbox, '@');
    expect(await screen.findByText('Customers DB')).toBeInTheDocument();

    await user.keyboard('{Enter}');

    expect(textbox).toHaveValue('@customers_db ');
  });

  it.each([
    {
      itemKind: 'connection',
      query: '@',
      itemName: 'Customers DB',
      expectedValue: '@customers_db ',
    },
    {
      itemKind: 'project',
      query: '@alp',
      itemName: 'Alpha Site',
      expectedValue: '@alpha_site ',
    },
  ])(
    'selects a $itemKind mention with a click',
    async ({ query, itemName, expectedValue }) => {
      const user = userEvent.setup();
      render(<ControlledPromptInput />);

      const textbox = screen.getByRole('textbox');
      await user.type(textbox, query);

      const row = await screen.findByText(itemName);
      expect(textbox).toHaveFocus();
      expect(row).toBeVisible();

      await user.click(row);

      expect(textbox).toHaveValue(expectedValue);
      expect(textbox).toHaveFocus();
      await waitFor(() => {
        expect(screen.queryByText(itemName)).not.toBeInTheDocument();
        expect(textbox).toHaveProperty('selectionStart', expectedValue.length);
        expect(textbox).toHaveProperty('selectionEnd', expectedValue.length);
      });
    },
  );

  it('keeps the add-connection row clickable when there are no mentionables', async () => {
    const user = userEvent.setup();
    const onMentionAddNewClick = vi.fn();
    render(
      <ControlledPromptInput
        mentionables={[]}
        onMentionAddNewClick={onMentionAddNewClick}
      />,
    );

    const textbox = screen.getByRole('textbox');
    await user.type(textbox, '@');
    const addConnectionRow = await screen.findByText('Add a connection');

    expect(textbox).toHaveFocus();
    await user.click(addConnectionRow);

    expect(onMentionAddNewClick).toHaveBeenCalledOnce();
    expect(screen.queryByText('Add a connection')).not.toBeInTheDocument();
    expect(textbox).toHaveFocus();
  });

  it('dismisses the menu without inserting when focus moves outside', async () => {
    const user = userEvent.setup();
    render(
      <>
        <ControlledPromptInput />
        <button type="button">Outside</button>
      </>,
    );

    const textbox = screen.getByRole('textbox');
    await user.type(textbox, '@');
    expect(await screen.findByText('Customers DB')).toBeInTheDocument();

    const outsideButton = screen.getByRole('button', { name: 'Outside' });
    await user.click(outsideButton);

    expect(outsideButton).toHaveFocus();
    expect(textbox).toHaveValue('@');
    expect(screen.queryByText('Customers DB')).not.toBeInTheDocument();
  });

  it.each(['@prod', '@big query', '@bigquery'])(
    'shows a BigQuery connection for query %s',
    async (query) => {
      const user = userEvent.setup();
      render(<ControlledPromptInput mentionables={[
        { ...bigQueryConnection, kind: 'connection' },
      ]} />);

      await user.type(screen.getByRole('textbox'), query);

      expect(await screen.findByText('Prod')).toBeInTheDocument();
      expect(screen.getByText('Google BigQuery')).toBeInTheDocument();
    },
  );

  it('reports mention trigger activity even when stale items have no matches', async () => {
    const user = userEvent.setup();
    const onMentionMenuOpenChange = vi.fn();
    function NoMatchPromptInput() {
      const [value, setValue] = useState('');
      return (
        <PromptInput
          value={value}
          onChange={setValue}
          onSubmit={vi.fn()}
          enableVoiceRecording={false}
          mentionables={[{ ...connection, kind: 'connection' }]}
          onMentionMenuOpenChange={onMentionMenuOpenChange}
        />
      );
    }

    render(<NoMatchPromptInput />);
    await user.type(screen.getByRole('textbox'), '@new_project');

    expect(screen.queryByText('Customers DB')).not.toBeInTheDocument();
    expect(onMentionMenuOpenChange).toHaveBeenCalledWith(true);
  });

  it('renders only source project rows when mapped projects include clones', async () => {
    const user = userEvent.setup();
    const sourceProjects = [
      {
        id: 'ca-workspace-alpha-site',
        name: 'Alpha Site',
        description: 'Marketing site rebuild',
        createdAt: '2026-06-10T12:00:00.000Z',
        updatedAt: '2026-06-11T12:00:00.000Z',
        clones: [
          {
            id: 'ca-workspace-alpha-site-v2',
            name: 'Alpha Site v2',
            description: 'Clone experiment',
            createdAt: '2026-06-11T12:00:00.000Z',
            updatedAt: '2026-06-11T12:00:00.000Z',
          },
        ],
      },
    ] as const;
    render(<ControlledPromptInput mentionables={projectsToMentionables(sourceProjects)} />);

    await user.type(screen.getByRole('textbox'), '@');

    expect(await screen.findByText('Alpha Site')).toBeInTheDocument();
    expect(screen.queryByText('Alpha Site v2')).not.toBeInTheDocument();
    expect(screen.getByText('Project')).toBeInTheDocument();
    expect(screen.queryByText('Clone')).not.toBeInTheDocument();
  });
});

describe('PromptInput workspace skills', () => {
  const skills = [
    { name: 'daily', description: 'Daily metrics' },
    { name: 'weekly-report', description: 'Monday metrics' },
  ];

  it('filters workspace skills, accepts with Enter and preserves the remaining text', async () => {
    const user = userEvent.setup();
    render(<ControlledPromptInput skills={skills} mentionMenuSide="bottom" />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/');
    expect(await screen.findByText('Workspace skills')).toBeVisible();
    expect(screen.getByRole('listbox').closest('[data-slot="popover-content"]')).toHaveAttribute('data-side', 'top');
    expect(screen.getByRole('option', { name: /daily/ })).toBeVisible();
    await user.keyboard('wee later{Home}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}');
    expect(await screen.findByText('Monday metrics')).toBeVisible();
    expect(screen.queryByRole('option', { name: /daily/ })).toBeNull();
    await user.keyboard('{Enter}');
    expect(input).toHaveValue('/weekly-report later');
    await waitFor(() => expect(input).toHaveProperty('selectionStart', '/weekly-report '.length));
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('submits a built-in command even when a skill name starts with it', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<ControlledPromptInput skills={[{ name: 'compact-report', description: 'Short report' }]} onSubmit={onSubmit} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/compact');
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.keyboard('{Enter}');
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(input).toHaveValue('/compact');
    await user.keyboard('-');
    expect(await screen.findByRole('option', { name: /compact-report/ })).toBeVisible();
  });

  it.each(['/monday', '/report'])('submits %s with Enter and accepts its non-prefix match with Tab', async (query) => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<ControlledPromptInput skills={skills} onSubmit={onSubmit} />);
    const input = screen.getByRole('textbox');
    await user.type(input, query);
    expect(await screen.findByRole('option', { name: /weekly-report/ })).toBeVisible();
    await user.keyboard('{Enter}');
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(input).toHaveValue(query);
    await user.keyboard('{Tab}');
    expect(input).toHaveValue('/weekly-report ');
  });

  it('accepts a description match with arrow navigation and Enter', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<ControlledPromptInput skills={skills} onSubmit={onSubmit} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/metrics');
    expect(await screen.findByRole('option', { name: /weekly-report/ })).toBeVisible();
    await user.keyboard('{ArrowDown}{Enter}');
    expect(input).toHaveValue('/weekly-report ');
    expect(onSubmit).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, '/metrics{Enter}');
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(input).toHaveValue('/metrics');
  });

  it.each([' rest', '  rest', ''])('replaces the whole skill token with trailing text %j', async (rest) => {
    const user = userEvent.setup();
    render(<ControlledPromptInput skills={skills} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/weekly-report' + rest);
    await user.keyboard('{Home}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}');
    expect(input).toHaveProperty('selectionStart', '/wee'.length);
    await user.click(await screen.findByRole('option', { name: /weekly-report/ }));
    expect(input).toHaveValue('/weekly-report' + (rest || ' '));
    await waitFor(() => {
      expect(input).toHaveProperty('selectionStart', '/weekly-report '.length);
      expect(input).toHaveProperty('selectionEnd', '/weekly-report '.length);
    });
  });

  it('keeps Escape dismissed until the value changes and accepts the highlighted skill with Tab', async () => {
    const user = userEvent.setup();
    render(<ControlledPromptInput skills={skills} autocomplete={{
      enabled: true, contextKey: 'workspace-skill', getSuggestions: vi.fn(async () => [{ id: 'one', text: 'ghost' }]),
    }} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/');
    await screen.findByRole('listbox');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(input).toHaveFocus();
    await user.keyboard('{ArrowLeft}{ArrowRight}');
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.keyboard('d{Backspace}');
    await screen.findByRole('listbox');
    await user.keyboard('{ArrowDown}{Tab}');
    expect(input).toHaveValue('/weekly-report ');
    expect(input).toHaveFocus();
  });

  it('filters by description and accepts a click without blurring the composer', async () => {
    const user = userEvent.setup();
    render(<ControlledPromptInput skills={skills} mentionMenuSide="top" slashMenuSide="bottom" />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/monday');
    const list = await screen.findByRole('listbox');
    expect(list.closest('[data-slot="popover-content"]')).toHaveAttribute('data-side', 'bottom');
    expect(list.style.maxHeight).toBe('min(320px, 40vh, var(--radix-popover-content-available-height, 320px))');
    await user.click(await screen.findByRole('option', { name: /weekly-report/ }));
    expect(input).toHaveValue('/weekly-report ');
    expect(input).toHaveFocus();
  });

  it.each([{ available: [] }, { available: skills }])('hides the menu without any matches', async ({ available }) => {
    const user = userEvent.setup();
    render(<ControlledPromptInput skills={available} />);
    await user.type(screen.getByRole('textbox'), available.length ? '/zzz' : '/');
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});
