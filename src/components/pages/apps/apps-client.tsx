'use client';

import { useCallback, useMemo, useState } from 'react';
import {
  Link,
  useNavigate,
  useNavigation,
  useSearchParams,
  useRevalidator,
  useSubmit,
} from 'react-router';
import { toast } from 'sonner';
import { useAuthData } from '@/hooks/use-auth-data';
import { useBillingDialogPresence } from '@/hooks/use-billing-dialog-presence';
import {
  isWorkspaceSwitchSupersededError,
  useSwitchWorkspace,
} from '@/hooks/use-auth-actions';
import type { WorkspaceWithAccess, WorkerScriptWithCreator } from '@/types';
import { APP_BUILD_ID } from '@/lib/app-build-id';
import { type AppUrlInput, getPreferredAppUrl } from '@/lib/app-url';
import { buildAppThreadFallbackTitle } from '@/lib/thread-title';
import { buildAppWorkSystemMessage } from '@/lib/app-chat-context';
import { PageHeader } from '@/components/page-header';
import { AppCard } from './AppCard';
import { AppSettingsDialog } from './AppSettingsDialog';
import { AppCardSkeleton } from './AppCardSkeleton';
import { SwitchWorkspaceDialog } from '@/components/history/switch-workspace-dialog';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AlertTriangle, LayoutGrid, Sparkles } from 'lucide-react';

const FREE_DB_CAP_MB = 500;
const FREE_DB_WARN_BYTES = 350 * 1024 * 1024; // 70% of 500 MiB
const STARTER_DB_CAP_MB = 1024;
const STARTER_DB_WARN_BYTES = 716 * 1024 * 1024; // 70% of 1 GiB

function formatMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function getDbCapForTier(tier: string): { capMb: number; warnBytes: number; label: string } | null {
  if (tier === 'free') {
    return { capMb: FREE_DB_CAP_MB, warnBytes: FREE_DB_WARN_BYTES, label: '500 MB Free' };
  }
  if (tier === 'starter') {
    return { capMb: STARTER_DB_CAP_MB, warnBytes: STARTER_DB_WARN_BYTES, label: '1 GB Starter' };
  }
  return null;
}

interface AppsClientProps {
  initialApps: WorkerScriptWithCreator[];
  orgSlug: string;
  orgQuotaTier?: string;
  hostname?: AppUrlInput;
  initialNow: number;
  orgCustomDomain?: string | null;
}

export default function AppsClient({
  initialApps,
  orgSlug,
  orgQuotaTier = 'free',
  hostname,
  initialNow,
  orgCustomDomain,
}: AppsClientProps) {
  const {
    currentOrg,
    currentWorkspace,
    orgs,
    workspaces,
  } = useAuthData();
  const { openPlanUpgrade } = useBillingDialogPresence();
  const navigate = useNavigate();
  const { switchWorkspace } = useSwitchWorkspace();

  const submit = useSubmit();
  const navigation = useNavigation();
  const [searchParams, setSearchParams] = useSearchParams();
  const revalidator = useRevalidator();
  const filter = (searchParams.get('filter') as 'this-workspace' | 'all-workspaces') || 'this-workspace';

  const [settingsDialogOpen, setSettingsDialogOpen] = useState(false);
  const [selectedApp, setSelectedApp] = useState<WorkerScriptWithCreator | null>(null);
  const [referenceTime, setReferenceTime] = useState(initialNow);

  // Switch workspace dialog state
  const [switchDialog, setSwitchDialog] = useState<{
    open: boolean;
    app: WorkerScriptWithCreator | null;
    workspace: WorkspaceWithAccess | null;
    action: 'chat' | null;
  }>({ open: false, app: null, workspace: null, action: null });
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const workspaceMap = useMemo(
    () => new Map((workspaces ?? []).map((workspace) => [workspace.id, workspace])),
    [workspaces]
  );

  const loading = revalidator.state === 'loading';
  const chatLoading =
    navigation.state !== 'idle' &&
    navigation.formData?.get('intent') === 'createThreadAndStart';
  const apps = initialApps;

  const handleOpenSettings = (app: WorkerScriptWithCreator) => {
    setSelectedApp(app);
    setSettingsDialogOpen(true);
  };

  const handleSettingsSuccess = () => {
    if (revalidator.state === 'idle') {
      revalidator.revalidate();
      setReferenceTime(Date.now());
    }
  };

  const handleSettingsDialogOpenChange = (open: boolean) => {
    setSettingsDialogOpen(open);
    if (!open) {
      setSelectedApp(null);
    }
  };

  const handleStartChat = useCallback((app: WorkerScriptWithCreator) => {
    if (!currentWorkspace?.id) {
      toast.error('No workspace selected');
      return;
    }

    // Check if app is in a different workspace - open switch dialog
    if (app.workspace_id !== currentWorkspace.id) {
      const targetWorkspace = workspaceMap.get(app.workspace_id);
      if (targetWorkspace) {
        setSwitchDialog({ open: true, app, workspace: targetWorkspace, action: 'chat' });
      } else {
        toast.error('Could not find target workspace');
      }
      return;
    }

    // Prevent double-clicks while fetcher is busy
    if (chatLoading) return;
    const threadTitle = buildAppThreadFallbackTitle(app.script_name);
    const appUrl = getPreferredAppUrl(app, { hostname, orgSlug, orgCustomDomain });
    const systemMessage = buildAppWorkSystemMessage({
      scriptName: app.script_name,
      appUrl,
      projectId: app.project_id,
    });

    submit(
      {
        intent: 'createThreadAndStart',
        clientBuildId: APP_BUILD_ID,
        initialTitle: threadTitle,
        firstMessage: systemMessage,
        previewApps: app.script_name,
      },
      { method: 'post', action: '/chat' }
    );
  }, [chatLoading, currentWorkspace?.id, hostname, orgCustomDomain, orgSlug, submit, workspaceMap]);

  const currentMembership = orgs.find((entry) => entry.org_id === currentOrg?.id);
  const isAdmin = currentMembership?.role === 'owner' || currentMembership?.role === 'admin';
  const currentWorkspaceId = currentWorkspace?.id ?? null;
  const isFreeQuotaTier = orgQuotaTier === 'free';

  const handleUpgradeClick = useCallback(
    (reason: 'default' | 'app_limit' = 'default') => {
      if (!openPlanUpgrade(reason)) {
        navigate('/settings/organization/billing');
      }
    },
    [navigate, openPlanUpgrade],
  );

  const trippedApps = useMemo(
    () => apps.filter((app) => (app.usage?.quotaTrips ?? 0) > 0),
    [apps],
  );
  const nearDbCapApps = useMemo(
    () =>
      apps.filter((app) => {
        if ((app.usage?.quotaTrips ?? 0) > 0) return false;
        const effectiveTier = app.usage?.quotaTier || orgQuotaTier;
        const cap = getDbCapForTier(effectiveTier);
        if (!cap) return false;
        return (app.usage?.maxDbSizeBytes ?? 0) >= cap.warnBytes;
      }),
    [apps, orgQuotaTier],
  );
  const nearDbCapLabel = getDbCapForTier(orgQuotaTier)?.label ?? '500 MB Free';

  const handleFilterChange = useCallback(
    (value: 'this-workspace' | 'all-workspaces') => {
      setSearchParams({ filter: value });
    },
    [setSearchParams]
  );

  // Handle workspace switch confirmation
  const handleConfirmSwitch = useCallback(async () => {
    if (!switchDialog.workspace || !switchDialog.app) return;
    const targetWorkspace = switchDialog.workspace;
    const targetApp = switchDialog.app;
    const targetAction = switchDialog.action;

    setSwitchingWorkspace(true);
    try {
      await switchWorkspace(targetWorkspace.id);
      setSwitchDialog({ open: false, app: null, workspace: null, action: null });

      // After switch, perform the original action
      if (targetAction === 'chat') {
        // Re-trigger chat start - workspace is now correct
        const threadTitle = buildAppThreadFallbackTitle(targetApp.script_name);
        const appUrl = getPreferredAppUrl(targetApp, { hostname, orgSlug, orgCustomDomain });
        const systemMessage = buildAppWorkSystemMessage({
          scriptName: targetApp.script_name,
          appUrl,
          projectId: targetApp.project_id,
        });
        submit(
          {
            intent: 'createThreadAndStart',
            clientBuildId: APP_BUILD_ID,
            initialTitle: threadTitle,
            firstMessage: systemMessage,
            previewApps: targetApp.script_name,
          },
          { method: 'post', action: '/chat' }
        );
      }
    } catch (error) {
      if (isWorkspaceSwitchSupersededError(error)) return;
      toast.error('Failed to switch workspace');
      console.error('Failed to switch workspace:', error);
    } finally {
      setSwitchingWorkspace(false);
    }
  }, [hostname, orgCustomDomain, orgSlug, switchDialog, switchWorkspace, submit]);

  return (
    <>
      <PageHeader breadcrumbs={[{ label: 'Apps' }]} />

      <div className="flex-1 min-h-0">
        <ScrollArea className="h-full">
          <div className="mx-auto w-full max-w-5xl flex-1 px-4 py-6 md:px-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h1 className="text-2xl font-semibold">Apps</h1>
                <p className="mt-1 text-sm text-muted-foreground">
                  Manage your deployed applications and their access settings.
                </p>
              </div>
              {(isFreeQuotaTier || orgQuotaTier === 'starter') && isAdmin ? (
                <Button
                  type="button"
                  size="sm"
                  className="gap-1.5 cursor-pointer"
                  onClick={() => handleUpgradeClick('app_limit')}
                >
                  <Sparkles className="size-4" />
                  Upgrade plan
                </Button>
              ) : null}
            </div>

            {trippedApps.length > 0 ? (
              <div
                role="alert"
                className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm"
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
                  <div className="min-w-0">
                    <p className="font-medium text-foreground">
                      {trippedApps.length === 1
                        ? `${trippedApps[0].script_name} hit a hosted app limit in the last 24h`
                        : `${trippedApps.length} apps hit a hosted app limit in the last 24h`}
                    </p>
                    {trippedApps.map((app) => app.usage?.limitSummary ? (
                      <p key={app.script_name} className="mt-0.5 text-xs text-foreground">
                        {trippedApps.length > 1 ? `${app.script_name}: ` : ''}{app.usage.limitSummary}
                      </p>
                    ) : null)}
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Upgrade to Starter (1 GB database, 5× limits) or Pro (4 GB database, 20× limits) — your apps recover automatically with no redeploy required.
                    </p>
                  </div>
                </div>
                {isAdmin ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    className="shrink-0 gap-1.5 cursor-pointer"
                    onClick={() => handleUpgradeClick('app_limit')}
                  >
                    <Sparkles className="size-3.5" />
                    Upgrade plan
                  </Button>
                ) : (
                  <Link
                    to="/settings/organization/billing"
                    className="shrink-0 text-xs font-medium text-destructive underline underline-offset-4"
                  >
                    View billing
                  </Link>
                )}
              </div>
            ) : nearDbCapApps.length > 0 ? (
              <div
                role="status"
                className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm"
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <div className="min-w-0">
                    <p className="font-medium text-foreground">
                      {nearDbCapApps.length === 1
                        ? `${nearDbCapApps[0].script_name} is using ${formatMb(nearDbCapApps[0].usage?.maxDbSizeBytes ?? 0)} of its ${nearDbCapLabel} database limit`
                        : `${nearDbCapApps.length} apps are approaching the ${nearDbCapLabel} database limit`}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Upgrade to Starter (1 GB, 5× limits) or Pro (4 GB, 20× limits) to expand app database and daily usage capacity automatically.
                    </p>
                  </div>
                </div>
                {isAdmin ? (
                  <Button
                    type="button"
                    size="sm"
                    className="shrink-0 gap-1.5 cursor-pointer"
                    onClick={() => handleUpgradeClick('app_limit')}
                  >
                    <Sparkles className="size-3.5" />
                    Upgrade plan
                  </Button>
                ) : (
                  <Link
                    to="/settings/organization/billing"
                    className="shrink-0 text-xs font-medium text-amber-700 underline underline-offset-4 dark:text-amber-300"
                  >
                    View billing
                  </Link>
                )}
              </div>
            ) : null}

            <div className="mt-4 flex items-center justify-between">
              <Tabs
                value={filter}
                onValueChange={(value) =>
                  handleFilterChange(value as 'this-workspace' | 'all-workspaces')
                }
              >
                <TabsList variant="line">
                  <TabsTrigger value="this-workspace">This workspace</TabsTrigger>
                  <TabsTrigger value="all-workspaces">All workspaces</TabsTrigger>
                </TabsList>
              </Tabs>
            </div>

            
            {loading ? (
              <div className="@container">
                <div className="mt-6 grid gap-4 @[580px]:grid-cols-2 @[880px]:grid-cols-3">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <AppCardSkeleton key={i} />
                  ))}
                </div>
              </div>
            ) : apps.length === 0 ? (
              <div className="mt-32 flex flex-col items-center justify-center text-center">
                <div className="flex size-24 items-center justify-center rounded-full bg-muted">
                  <LayoutGrid className="size-10 text-muted-foreground" />
                </div>
                <h2 className="mt-6 text-2xl font-semibold">No apps yet</h2>
                <p className="mt-2 text-muted-foreground">
                  Deploy an app to see your published apps here.
                </p>
              </div>
            ) : (
              <div className="@container">
                <div className="mt-6 grid gap-4 @[580px]:grid-cols-2 @[880px]:grid-cols-3">
                  {apps.map((app) => (
                    <AppCard
                      key={app.script_name}
                      app={app}
                      creator={app.creator}
                      workspace={workspaceMap.get(app.workspace_id) ?? null}
                      showWorkspaceBadge={Boolean(
                        filter === 'all-workspaces' &&
                          currentWorkspaceId &&
                          app.workspace_id !== currentWorkspaceId
                      )}
                      isAdmin={isAdmin}
                      orgQuotaTier={orgQuotaTier}
                      hostname={hostname}
                      orgSlug={orgSlug}
                      orgCustomDomain={orgCustomDomain}
                      now={referenceTime}
                      onOpenSettings={handleOpenSettings}
                      onStartChat={handleStartChat}
                      onUpgrade={() => handleUpgradeClick('app_limit')}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        </ScrollArea>
      </div>

      {selectedApp && (
        <AppSettingsDialog
          open={settingsDialogOpen}
          onOpenChange={handleSettingsDialogOpenChange}
          app={selectedApp}
          orgSlug={orgSlug}
          orgQuotaTier={orgQuotaTier}
          isAdmin={isAdmin}
          hostname={hostname}
          orgCustomDomain={orgCustomDomain}
          onSuccess={handleSettingsSuccess}
          onUpgrade={() => handleUpgradeClick('app_limit')}
        />
      )}

      {switchDialog.workspace && (
        <SwitchWorkspaceDialog
          open={switchDialog.open}
          onOpenChange={(open) => {
            if (!open) {
              setSwitchDialog({ open: false, app: null, workspace: null, action: null });
            }
          }}
          workspace={switchDialog.workspace}
          onConfirm={handleConfirmSwitch}
          loading={switchingWorkspace}
          description="This app belongs to a different workspace. Switch to {workspace} to start a chat about this app."
        />
      )}

    </>
  );
}
