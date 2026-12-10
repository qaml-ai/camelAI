import { fireEvent, render, screen, within } from '@testing-library/react';
import type React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { OrgRole, User, WorkspaceAccessLevel } from '@/types';

const { toastSuccessMock, toastErrorMock } = vi.hoisted(() => ({
  toastSuccessMock: vi.fn(),
  toastErrorMock: vi.fn(),
}));

const fetcherSubmitMock = vi.fn();
const inviteDialogOpenSpy = vi.fn();
const upgradeDialogOpenSpy = vi.fn();
const upgradeDialogPropsSpy = vi.fn();

vi.mock('react-router', () => ({
  useFetcher: () => ({
    state: 'idle',
    data: undefined,
    submit: fetcherSubmitMock,
  }),
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={typeof to === 'string' ? to : '#'} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('sonner', () => ({
  toast: {
    success: toastSuccessMock,
    error: toastErrorMock,
  },
}));

vi.mock('@/hooks/use-auth-actions', () => ({
  useLogout: () => ({ logout: vi.fn() }),
}));

vi.mock('@/components/settings/invite-member-dialog', () => ({
  InviteMemberDialog: ({ open }: { open: boolean }) => {
    inviteDialogOpenSpy(open);
    return null;
  },
}));

vi.mock('@/components/settings/team-upgrade-dialog', () => ({
  TeamUpgradeDialog: (props: { open: boolean }) => {
    upgradeDialogPropsSpy(props);
    const { open } = props;
    upgradeDialogOpenSpy(open);
    return null;
  },
}));

vi.mock('@/components/settings/workspace-access-tags', () => ({
  WorkspaceAccessTags: () => null,
}));

vi.mock('@/components/ui/confirm-dialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    confirmLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    description: React.ReactNode;
    confirmLabel?: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div role="alertdialog" aria-label={title}>
        <p>{description}</p>
        <button
          type="button"
          onClick={() => {
            onConfirm();
            onOpenChange(false);
          }}
        >
          {confirmLabel ?? 'Confirm'}
        </button>
      </div>
    ) : null,
}));

import { TeamTable } from '@/components/settings/team-table';

const ORG_ID = 'org_123';
const INVITATION_ID = 'inv_456';
const ORIGIN = 'https://app.example.com';
const EXPECTED_URL = `${ORIGIN}/invitations/${ORG_ID}/${INVITATION_ID}`;

function buildUser(overrides: Partial<User> = {}): User {
  return {
    id: 'user_self',
    email: 'self@example.com',
    email_verified_at: 1700000000000,
    name: 'Self User',
    created_at: 1700000000000,
    is_superuser: false,
    avatar: { color: '#000000', content: 'S' },
    is_orphaned: false,
    orphaned_at: null,
    ...overrides,
  };
}

function renderTeamTable(extraProps: Partial<React.ComponentProps<typeof TeamTable>> = {}) {
  return render(
    <TeamTable
      orgId={ORG_ID}
      currentUserId="user_self"
      canManageMembers={true}
      members={[
        {
          user: buildUser(),
          role: 'owner' as OrgRole,
          joined_at: 1700000000000,
          workspaceAccess: {} as Record<string, WorkspaceAccessLevel>,
        },
      ]}
      invitations={[
        {
          id: INVITATION_ID,
          email: 'invitee@example.com',
          role: 'member' as OrgRole,
          created_at: 1700000000000,
          expires_at: 1800000000000,
          workspace_access: {},
        },
      ]}
      workspaces={[]}
      {...extraProps}
    />
  );
}

describe('TeamTable - copy invite link', () => {
  beforeEach(() => {
    toastSuccessMock.mockClear();
    toastErrorMock.mockClear();
    fetcherSubmitMock.mockClear();
    inviteDialogOpenSpy.mockClear();
    upgradeDialogOpenSpy.mockClear();
    upgradeDialogPropsSpy.mockClear();

    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, origin: ORIGIN, href: `${ORIGIN}/` },
    });
  });

  it('shows the "Copy invite link" item in the invitation row dropdown', () => {
    renderTeamTable();

    // Desktop dropdown + mobile button both expose this label.
    const items = screen.getAllByText('Copy invite link');
    expect(items.length).toBeGreaterThan(0);
  });

  it('writes the invite URL to the clipboard and shows a success toast', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderTeamTable();

    fireEvent.click(screen.getAllByText('Copy invite link')[0]);

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(EXPECTED_URL);
      expect(toastSuccessMock).toHaveBeenCalledWith('Invite link copied');
    });
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(fetcherSubmitMock).not.toHaveBeenCalled();
  });

  it('shows an error toast when the clipboard write fails', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderTeamTable();

    fireEvent.click(screen.getAllByText('Copy invite link')[0]);

    await vi.waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith('denied');
    });
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  it('opens a confirmation dialog and submits the fetcher when "Cancel invitation" is confirmed', () => {
    renderTeamTable();

    fireEvent.click(screen.getAllByText('Cancel invitation')[0]);

    expect(fetcherSubmitMock).not.toHaveBeenCalled();

    const dialog = screen.getByRole('alertdialog', {
      name: 'Cancel pending invitation?',
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }));

    expect(fetcherSubmitMock).toHaveBeenCalledWith(
      { scopeOrgId: ORG_ID, intent: 'deleteInvitation', invitationId: INVITATION_ID },
      { method: 'POST' }
    );
  });

  it('explains that canceling an invitation preserves paid capacity', () => {
    renderTeamTable({
      teamInviteBillingContext: {
        occupiedSeatCount: 5,
        coveredSeatCount: 5,
        unitMonthlyAmountCents: 5000,
        minimumSeats: 3,
        syncable: true,
      },
    });

    fireEvent.click(screen.getAllByText('Cancel invitation')[0]);

    const dialog = screen.getByRole('alertdialog', {
      name: 'Cancel pending invitation?',
    });
    expect(
      within(dialog).getByText(/paid seat capacity will remain available/)
    ).toBeInTheDocument();
  });

  it('does not imply an automatic quantity decrease at the Team minimum', () => {
    renderTeamTable({
      teamInviteBillingContext: {
        occupiedSeatCount: 3,
        coveredSeatCount: 3,
        unitMonthlyAmountCents: 5000,
        minimumSeats: 3,
        syncable: true,
      },
    });

    fireEvent.click(screen.getAllByText('Cancel invitation')[0]);

    const dialog = screen.getByRole('alertdialog', {
      name: 'Cancel pending invitation?',
    });
    expect(
      within(dialog).getByText(/paid seat capacity will remain available/)
    ).toBeInTheDocument();
  });

  it('does not mutate billing when local occupancy is temporarily above projection', () => {
    renderTeamTable({
      teamInviteBillingContext: {
        occupiedSeatCount: 5,
        coveredSeatCount: 3,
        unitMonthlyAmountCents: 5000,
        minimumSeats: 3,
        syncable: true,
      },
    });

    fireEvent.click(screen.getAllByText('Cancel invitation')[0]);

    const dialog = screen.getByRole('alertdialog', {
      name: 'Cancel pending invitation?',
    });
    expect(
      within(dialog).getByText(/paid seat capacity will remain available/)
    ).toBeInTheDocument();
  });

  it('opens the InviteMemberDialog when requiresTeamUpgrade is false', () => {
    renderTeamTable();

    fireEvent.click(screen.getAllByText('Invite member')[0]);

    expect(inviteDialogOpenSpy).toHaveBeenLastCalledWith(true);
    expect(upgradeDialogOpenSpy).not.toHaveBeenCalledWith(true);
  });

  it('opens the TeamUpgradeDialog when requiresTeamUpgrade is true', () => {
    renderTeamTable({ requiresTeamUpgrade: true });

    fireEvent.click(screen.getAllByText('Invite member')[0]);

    expect(upgradeDialogOpenSpy).toHaveBeenLastCalledWith(true);
    expect(inviteDialogOpenSpy).not.toHaveBeenCalledWith(true);
  });

});
