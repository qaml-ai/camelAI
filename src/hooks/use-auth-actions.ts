'use client';

import { useCallback, useRef, useState } from 'react';
import { useNavigate, useRevalidator } from 'react-router';
import { clearAllCodeDrafts } from '@/lib/project-code-drafts';
import { workspaceLandingDestination } from "@/lib/workspace-location";
import { resetAllAutocompleteSessions } from '@/hooks/use-chat-autocomplete';
import { announceAccountChange } from '@/lib/account-sync.client';
import { setTabUser, setTabWorkspace } from '@/lib/tab-workspace.client';
import { navigateToRequiredOrgSso } from '@/lib/org-sso-navigation';

type AuthActionResponse = {
  success?: boolean;
  error?: string;
  code?: string;
  redirect?: string;
  accessLogoutUrl?: string | null;
};

async function postJsonAction(
  url: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<AuthActionResponse> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (body) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
    signal,
  });
  const contentType = response.headers.get('content-type') ?? '';
  const data = contentType.includes('application/json')
    ? ((await response.json()) as AuthActionResponse)
    : {};

  if (!response.ok || data.error) {
    throw Object.assign(
      new Error(data.error ?? `Request failed with status ${response.status}`),
      { code: data.code, redirect: data.redirect },
    );
  }

  return data;
}

/**
 * Hook for logging out the current user.
 * After logout, navigates to /login.
 */
export function useLogout() {
  const navigate = useNavigate();
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const logout = useCallback(async () => {
    setIsLoggingOut(true);
    setError(undefined);
    resetAllAutocompleteSessions();
    try {
      const data = await postJsonAction('/api/auth/logout');
      clearAllCodeDrafts();
      resetAllAutocompleteSessions();
      setTabWorkspace(null);
      setTabUser(null);
      announceAccountChange();
      if (data.accessLogoutUrl) {
        window.location.assign(data.accessLogoutUrl);
        return;
      }
      navigate('/login');
    } catch (caught) {
      if (caught instanceof Error && 'code' in caught && caught.code === 'tab_user_changed') {
        window.location.reload();
        return;
      }
      const nextError =
        caught instanceof Error ? caught.message : 'Failed to log out';
      setError(nextError);
      console.error('Failed to log out:', caught);
    } finally {
      setIsLoggingOut(false);
    }
  }, [navigate]);

  return {
    logout,
    isLoggingOut,
    error,
  };
}

let activeWorkspaceSwitchController: AbortController | null = null;
let activeOrgSwitchController: AbortController | null = null;

export class WorkspaceSwitchSupersededError extends Error {
  constructor() {
    super('Workspace switch was superseded');
    this.name = 'WorkspaceSwitchSupersededError';
  }
}

export function isWorkspaceSwitchSupersededError(
  error: unknown,
): error is WorkspaceSwitchSupersededError {
  return error instanceof WorkspaceSwitchSupersededError;
}

export class OrgSwitchSupersededError extends Error {
  constructor() {
    super('Organization switch was superseded');
    this.name = 'OrgSwitchSupersededError';
  }
}

export function isOrgSwitchSupersededError(
  error: unknown,
): error is OrgSwitchSupersededError {
  return error instanceof OrgSwitchSupersededError;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function useRefreshAfterSwitch() {
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  return useCallback(async () => {
    const destination = workspaceLandingDestination(new URL(window.location.href), true);
    if (destination && destination !== window.location.pathname + window.location.search + window.location.hash) {
      await navigate(destination, { replace: true, preventScrollReset: true, state: window.history.state?.usr });
    }
    // React Router may reuse parent layout data when moving from a thread to /chat.
    await revalidator.revalidate();
  }, [navigate, revalidator]);
}

/**
 * Hook for switching the current workspace.
 * Explicitly revalidates loaders after the session cookie changes.
 * Returns a Promise that resolves when the switch completes successfully.
 */
export function useSwitchWorkspace() {
  const refresh = useRefreshAfterSwitch();
  const requestIdRef = useRef(0);
  const [isSwitching, setIsSwitching] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const switchWorkspace = useCallback(
    async (workspaceId: string): Promise<void> => {
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      setIsSwitching(true);
      setError(undefined);
      activeWorkspaceSwitchController?.abort();
      const controller = new AbortController();
      activeWorkspaceSwitchController = controller;

      try {
        const response = await fetch('/api/auth/switch-workspace', {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ workspaceId }),
          credentials: 'same-origin',
          signal: controller.signal,
        });
        const contentType = response.headers.get('content-type') ?? '';
        const data = contentType.includes('application/json')
          ? ((await response.json()) as AuthActionResponse)
          : {};

        if (!response.ok || data.error) {
          if (!controller.signal.aborted && requestIdRef.current === requestId &&
              navigateToRequiredOrgSso(data)) throw new WorkspaceSwitchSupersededError();
          throw new Error(data.error ?? 'Failed to switch workspace');
        }

        await refresh();
        if (controller.signal.aborted || requestIdRef.current !== requestId) {
          throw new WorkspaceSwitchSupersededError();
        }
      } catch (caught) {
        if (isAbortError(caught)) {
          throw new WorkspaceSwitchSupersededError();
        }
        if (caught instanceof WorkspaceSwitchSupersededError) {
          throw caught;
        }

        const nextError =
          caught instanceof Error
            ? caught
            : new Error('Failed to switch workspace');
        if (requestIdRef.current === requestId) {
          setError(nextError.message);
        }
        throw nextError;
      } finally {
        if (activeWorkspaceSwitchController === controller) {
          activeWorkspaceSwitchController = null;
        }
        if (requestIdRef.current === requestId) {
          setIsSwitching(false);
        }
      }
    },
    [refresh]
  );

  return {
    switchWorkspace,
    isSwitching,
    error,
  };
}

/**
 * Hook for switching the current organization.
 * Explicitly revalidates loaders after the session cookie changes.
 * Returns a Promise that resolves when the switch completes successfully.
 */
export function useSwitchOrg() {
  const refresh = useRefreshAfterSwitch();
  const requestIdRef = useRef(0);
  const [isSwitching, setIsSwitching] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const switchOrg = useCallback(
    async (orgId: string): Promise<void> => {
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      setIsSwitching(true);
      setError(undefined);
      activeOrgSwitchController?.abort();
      const controller = new AbortController();
      activeOrgSwitchController = controller;

      try {
        await postJsonAction('/api/auth/switch-org', { orgId }, controller.signal);
        await refresh();
        if (controller.signal.aborted || requestIdRef.current !== requestId) {
          throw new OrgSwitchSupersededError();
        }
      } catch (caught) {
        if (isAbortError(caught)) {
          throw new OrgSwitchSupersededError();
        }
        if (caught instanceof OrgSwitchSupersededError) {
          throw caught;
        }
        if (caught instanceof Error && 'code' in caught && typeof caught.code === 'string' &&
            !controller.signal.aborted && requestIdRef.current === requestId &&
            navigateToRequiredOrgSso({
              code: caught.code,
              redirect: 'redirect' in caught && typeof caught.redirect === 'string' ? caught.redirect : undefined,
            })) throw new OrgSwitchSupersededError();

        const nextError =
          caught instanceof Error
            ? caught
            : new Error('Failed to switch organization');
        if (requestIdRef.current === requestId) {
          setError(nextError.message);
        }
        throw nextError;
      } finally {
        if (activeOrgSwitchController === controller) {
          activeOrgSwitchController = null;
        }
        if (requestIdRef.current === requestId) {
          setIsSwitching(false);
        }
      }
    },
    [refresh]
  );

  return {
    switchOrg,
    isSwitching,
    error,
  };
}
