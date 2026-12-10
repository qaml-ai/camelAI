import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, type ActionFunctionArgs } from 'react-router';
import { ShareStatusButton } from '@/components/chat-share-status-button';
import { expect, it, vi } from 'vitest';
import { APP_PUBLIC_ACCESS_REVOCATION_SETTLE_MS, waitForAppPublicAccessRevocation } from '../workers/main/src/app-public-access';

it('waits seven seconds for pre-change public confirmations to expire', async () => {
  const sleep = vi.fn(async (_ms: number) => {});
  await waitForAppPublicAccessRevocation(sleep);
  expect(APP_PUBLIC_ACCESS_REVOCATION_SETTLE_MS).toBe(7_000);
  expect(sleep).toHaveBeenCalledExactlyOnceWith(APP_PUBLIC_ACCESS_REVOCATION_SETTLE_MS);
});

it.each([
  { stored: true, current: 'Public', next: 'Private' },
  { stored: false, current: 'Private', next: 'Public' },
])('saves a change from $current to $next when the thread preview already says $next', async ({ stored, current, next }) => {
  const stalePreview = !stored;
  const onStatusChange = vi.fn();
  const initialLoad = Promise.withResolvers<void>();
  const loader = async () => {
    await initialLoad.promise;
    return { is_public: stored, can_change: true };
  };
  const save = Promise.withResolvers<void>();
  const action = vi.fn(async ({ request }: ActionFunctionArgs) => {
    const form = await request.clone().formData();
    await save.promise;
    stored = form.get('isPublic') === 'true';
    return { success: true, isPublic: stored };
  });
  const router = createMemoryRouter([
    { path: '/', Component: () => <ShareStatusButton scriptName="orders" orgId="org" workspaceId="team"
      isPublic={stalePreview} isAdmin={false} onStatusChange={onStatusChange} /> },
    { path: '/api/workspaces/team/apps/orders/visibility', loader },
    { path: '/apps', action },
  ]);
  const mounted = render(<RouterProvider router={router} />);
  try {
    const trigger = screen.getByRole('button', { name: next });
    await act(async () => initialLoad.resolve());
    expect(trigger).toHaveAccessibleName(current);
    expect(onStatusChange).toHaveBeenCalledExactlyOnceWith(stored);

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitemradio', { name: new RegExp(next) }));
    await waitFor(() => expect(action).toHaveBeenCalledOnce());
    const { request } = action.mock.calls[0][0];
    expect(request.method).toBe('POST');
    expect(Object.fromEntries(await request.formData())).toEqual({
      intent: 'setAppPublic', scriptName: 'orders', isPublic: String(stalePreview), scopeOrgId: 'org', scopeWorkspaceId: 'team',
    });
    expect(trigger).toHaveTextContent(`Making ${next.toLowerCase()}…`);
    await act(async () => save.resolve());
    expect(trigger).toBeEnabled();
    expect(trigger).toHaveAccessibleName(next);
    expect(onStatusChange).toHaveBeenLastCalledWith(stalePreview);
  } finally {
    mounted.unmount();
    router.dispose();
  }
});

it('refreshes the preview on mount and open, and keeps the submitted value through revalidation', async () => {
  let stored = true;
  const loader = vi.fn(async () => ({ is_public: stored }));
  const save = Promise.withResolvers<void>();
  const action = vi.fn(async (_args: ActionFunctionArgs) => {
    await save.promise;
    stored = true;
    return { success: true, isPublic: true };
  });
  function Preview() {
    const [isPublic, setIsPublic] = useState(false);
    return <ShareStatusButton scriptName="orders" orgId="org" workspaceId="team" isPublic={isPublic} isAdmin onStatusChange={setIsPublic} />;
  }
  const router = createMemoryRouter([
    { path: '/', Component: Preview },
    { path: '/api/workspaces/team/apps/orders/visibility', loader },
    { path: '/apps', action },
  ]);
  const mounted = render(<RouterProvider router={router} />);
  try {
    const trigger = await screen.findByRole('button', { name: 'Public' });
    expect(loader).toHaveBeenCalledTimes(1);
    stored = false; // Another editor made the app private.
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    await waitFor(() => expect(trigger).toHaveTextContent('Private'));
    expect(loader).toHaveBeenCalledTimes(2);
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Public/ }));
    await waitFor(() => expect(action).toHaveBeenCalledOnce());
    const form = await action.mock.calls[0][0].request.formData();
    expect(Object.fromEntries(form)).toEqual({
      intent: 'setAppPublic', scriptName: 'orders', isPublic: 'true', scopeOrgId: 'org', scopeWorkspaceId: 'team',
    });
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveTextContent('Making public…');
    expect(trigger.querySelector('.animate-spin')).toBeTruthy();

    const revalidation = Promise.withResolvers<{ is_public: boolean }>();
    loader.mockImplementationOnce(() => revalidation.promise);
    await act(async () => save.resolve());
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(3));
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveTextContent('Making public…');
    await act(async () => revalidation.resolve({ is_public: true }));
    await waitFor(() => expect(trigger).toBeEnabled());
    expect(trigger).toHaveTextContent('Public');
    expect(trigger.querySelector('.animate-spin')).toBeNull();
  } finally {
    mounted.unmount();
    router.dispose();
  }
});

it('reloads an external change to public without replaying the earlier private result', async () => {
  let stored = false;
  const initial = Promise.withResolvers<{ is_public: boolean }>();
  const refreshed = Promise.withResolvers<{ is_public: boolean }>();
  const loader = vi.fn(async () => stored ? refreshed.promise : initial.promise);
  const notified = vi.fn();
  function Preview() {
    const [isPublic, setIsPublic] = useState(false);
    return <>
      <button onClick={() => { stored = true; setIsPublic(true); }}>Agent update</button>
      <ShareStatusButton scriptName="orders" orgId="org" workspaceId="team" isPublic={isPublic} isAdmin
        onStatusChange={value => { notified(value); setIsPublic(value); }} />
    </>;
  }
  const router = createMemoryRouter([
    { path: '/', Component: Preview },
    { path: '/api/workspaces/team/apps/orders/visibility', loader },
  ]);
  const mounted = render(<RouterProvider router={router} />);
  try {
    await waitFor(() => expect(loader).toHaveBeenCalledOnce());
    await act(async () => initial.resolve({ is_public: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Agent update' }));
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Private' })).toBeEnabled();
    await act(async () => refreshed.resolve({ is_public: true }));
    expect(screen.getByRole('button', { name: 'Public' })).toBeEnabled();
    expect(notified).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
    router.dispose();
  }
});

it.each([true, false])('uses the workspace edit permission can_change=%s for both radio items', async canChange => {
  const router = createMemoryRouter([
    { path: '/', Component: () => <ShareStatusButton scriptName="orders" orgId="org" workspaceId="team" isPublic={false} isAdmin={!canChange} /> },
    { path: '/api/workspaces/team/apps/orders/visibility', loader: () => ({ is_public: false, can_change: canChange }) },
  ]);
  const mounted = render(<RouterProvider router={router} />);
  try {
    fireEvent.keyDown(screen.getByRole('button', { name: 'Private' }), { key: 'ArrowDown' });
    await waitFor(() => {
      const items = screen.getAllByRole('menuitemradio');
      expect(items).toHaveLength(2);
      for (const item of items) expect(item.hasAttribute('data-disabled')).toBe(!canChange);
    });
  } finally {
    mounted.unmount();
    router.dispose();
  }
});
