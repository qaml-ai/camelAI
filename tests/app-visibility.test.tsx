import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { ShareStatusButton } from '@/components/chat-share-status-button';
import { expect, it, vi } from 'vitest';
import { waitForAppPublicAccessRevocation } from '../workers/main/src/app-public-access';

it('waits six seconds for all public confirmations to expire', async () => {
  const sleep = vi.fn(async (_ms: number) => {});
  await waitForAppPublicAccessRevocation(sleep);
  expect(sleep).toHaveBeenCalledExactlyOnceWith(6_000);
});

it('refreshes the preview on mount and open, and keeps the submitted value through revalidation', async () => {
  let stored = true;
  const loader = vi.fn(async () => ({ is_public: stored }));
  const save = Promise.withResolvers<void>();
  const action = vi.fn(async () => {
    await save.promise;
    stored = true;
    return { success: true, isPublic: true };
  });
  function Preview() {
    const [isPublic, setIsPublic] = useState(false);
    return <ShareStatusButton scriptName="orders" workspaceId="team" isPublic={isPublic} isAdmin onStatusChange={setIsPublic} />;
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
