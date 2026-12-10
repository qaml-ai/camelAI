'use client';

import { useLayoutEffect, useState } from 'react';
import { useFetcher } from 'react-router';
import type { AppCreator, WorkerScriptWithCreator } from '@/types';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Progress } from '@/components/ui/progress';
import { AlertCircle, AlertTriangle, Database, ExternalLink, Loader2, Sparkles, Trash2 } from 'lucide-react';
import { AppSecretsSection } from './AppSecretsSection';
import { type AppUrlInput, getPreferredAppUrl } from '@/lib/app-url';
import { getContrastTextColor } from '@/lib/avatar';
import { ScopeFields } from "@/components/settings/scope-fields";
import {
  APP_VISIBILITY_SWITCH_NOTE,
  appVisibilitySavedMessage,
  buildSetAppPublicPayload,
} from '@/lib/app-visibility';
import { toast } from 'sonner';

const TIER_LIMIT_DISPLAY: Record<string, { label: string; dbCapBytes: number; writesCap: number }> = {
  free: { label: 'Free', dbCapBytes: 500 * 1024 * 1024, writesCap: 100_000 },
  starter: { label: 'Starter', dbCapBytes: 1 * 1024 * 1024 * 1024, writesCap: 500_000 },
  pro: { label: 'Pro', dbCapBytes: 4 * 1024 * 1024 * 1024, writesCap: 2_000_000 },
  enterprise: { label: 'Enterprise', dbCapBytes: 8 * 1024 * 1024 * 1024, writesCap: 10_000_000 },
};

function formatMbOrGb(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

interface AppSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  app: WorkerScriptWithCreator;
  orgId: string;
  scopeWorkspaceId: string;
  orgSlug: string;
  orgQuotaTier?: string;
  isAdmin: boolean;
  hostname?: AppUrlInput;
  orgCustomDomain?: string | null;
  onSuccess: () => void;
  onUpgrade?: () => void;
}

type PendingAppAction = 'save' | 'delete' | null;

interface AppSettingsDialogState {
  isPublic: boolean;
  error: string | null;
  confirmDeleteOpen: boolean;
  pendingAction: PendingAppAction;
}

function getInitialDialogState(app: WorkerScriptWithCreator): AppSettingsDialogState {
  return {
    isPublic: app.is_public,
    error: null,
    confirmDeleteOpen: false,
    pendingAction: null,
  };
}

function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function getCreatorLabel(creator: AppCreator | undefined, createdBy: string): string {
  const trimmedName = creator?.name?.trim();
  if (trimmedName) return trimmedName;
  const trimmedEmail = creator?.email?.trim();
  if (trimmedEmail) return trimmedEmail;
  if (createdBy?.startsWith('system')) return 'System';
  return 'Unknown';
}

function getInitials(label: string): string {
  const parts = label.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]?.slice(0, 2).toUpperCase() ?? '?';
  const first = parts[0]?.[0] ?? '';
  const last = parts[parts.length - 1]?.[0] ?? '';
  return `${first}${last}`.toUpperCase() || '?';
}

export function AppSettingsDialog({
  open,
  onOpenChange,
  app,
  orgId,
  scopeWorkspaceId,
  orgSlug,
  orgQuotaTier = 'free',
  isAdmin,
  hostname,
  orgCustomDomain,
  onSuccess,
  onUpgrade,
}: AppSettingsDialogProps) {
  const fetcher = useFetcher<{ success?: boolean; isPublic?: boolean; error?: string }>();
  const [dialogState, setDialogState] = useState(() => getInitialDialogState(app));
  const { isPublic, error, confirmDeleteOpen, pendingAction } = dialogState;
  const submitting = fetcher.state !== 'idle' && pendingAction === 'save';
  const deleting = fetcher.state !== 'idle' && pendingAction === 'delete';

  const appUrl = getPreferredAppUrl(app, { hostname, orgSlug, orgCustomDomain });
  const creator = app.creator;
  const creatorLabel = getCreatorLabel(creator, app.created_by);
  const creatorAvatar = creator?.avatar ?? null;
  const creatorContent = creatorAvatar?.content ?? getInitials(creatorLabel);
  const creatorFallbackStyle = creatorAvatar?.color
    ? {
        backgroundColor: creatorAvatar.color,
        color: getContrastTextColor(creatorAvatar.color),
      }
    : undefined;

  useLayoutEffect(() => {
    setDialogState(getInitialDialogState(app));
  }, [app]);

  useLayoutEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data && pendingAction) {
      if (fetcher.data.success) {
        if (pendingAction === 'save' && typeof fetcher.data.isPublic === 'boolean') {
          toast.success(appVisibilitySavedMessage(app.script_name, fetcher.data.isPublic));
        }
        onSuccess();
        handleClose();
      } else if (fetcher.data.error) {
        setDialogState((prev) => ({
          ...prev,
          error: fetcher.data?.error ?? null,
          pendingAction: null,
        }));
      } else {
        setDialogState((prev) => ({ ...prev, pendingAction: null }));
      }
    }
  }, [fetcher.state, fetcher.data, pendingAction, onSuccess]);

  const handleClose = () => {
    setDialogState(getInitialDialogState(app));
    onOpenChange(false);
  };

  const handleDialogOpenChange = (nextOpen: boolean) => {
    // A visibility save keeps running if the dialog closes; stay open until it answers.
    if (!nextOpen && submitting) return;
    if (!nextOpen) {
      handleClose();
    }
  };

  const handleSave = (event: React.FormEvent) => {
    event.preventDefault();
    setDialogState((prev) => ({ ...prev, error: null }));

    if (isPublic === app.is_public) {
      onSuccess();
      handleClose();
      return;
    }

    setDialogState((prev) => ({ ...prev, pendingAction: 'save' }));
    fetcher.submit(
      buildSetAppPublicPayload({
        scopeOrgId: orgId,
        scopeWorkspaceId,
        scriptName: app.script_name,
        isPublic,
      }),
      { method: 'POST', action: '/apps' }
    );
  };

  const handleDelete = () => {
    setDialogState((prev) => ({ ...prev, error: null, pendingAction: 'delete' }));
    fetcher.submit(
      {
        scopeOrgId: orgId,
        scopeWorkspaceId,
        intent: 'deleteApp',
        scriptName: app.script_name,
      },
      { method: 'POST', action: '/apps' }
    );
  };

  return (
    <>
      <Dialog open={open} onOpenChange={handleDialogOpenChange}>
        <DialogContent className="sm:max-w-xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>App Settings</DialogTitle>
            <DialogDescription>
              Manage settings for {app.script_name}.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSave}>
            <ScopeFields orgId={orgId} workspaceId={scopeWorkspaceId} />
            <div className="grid gap-5 py-2">
              {error && (
                <Alert variant="destructive">
                  <AlertCircle className="size-4" />
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              <div className="space-y-3">
                <p className="text-sm font-medium">Info</p>
                <div className="grid gap-4 rounded-lg border p-4 text-sm">
                  <div className="grid gap-1.5">
                    <Label className="text-muted-foreground">URL</Label>
                    <a
                      href={appUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-2 text-primary hover:underline"
                    >
                      {appUrl}
                      <ExternalLink className="size-3" />
                    </a>
                  </div>
                  <div className="grid gap-1.5">
                    <Label className="text-muted-foreground">Created</Label>
                    <p>{formatDate(app.created_at)}</p>
                  </div>
                  <div className="grid gap-1.5">
                    <Label className="text-muted-foreground">Last Updated</Label>
                    <p>{formatDate(app.updated_at)}</p>
                  </div>
                  <div className="grid gap-1.5">
                    <Label className="text-muted-foreground">Created By</Label>
                    <div className="flex items-center gap-2">
                      <Avatar size="sm">
                        <AvatarFallback
                          content={creatorContent}
                          style={creatorFallbackStyle}
                        >
                          {creatorContent}
                        </AvatarFallback>
                      </Avatar>
                      <span>{creatorLabel}</span>
                    </div>
                  </div>
                </div>
              </div>

              {app.usage ? (() => {
                const effectiveTier = app.usage.quotaTier || orgQuotaTier;
                const limits = TIER_LIMIT_DISPLAY[effectiveTier] ?? TIER_LIMIT_DISPLAY.free;
                const dbPct =
                  limits.dbCapBytes > 0
                    ? Math.min(100, Math.round((app.usage.maxDbSizeBytes / limits.dbCapBytes) * 100))
                    : 0;
                const writesPct =
                  limits.writesCap > 0
                    ? Math.min(100, Math.round((app.usage.rowsWritten / limits.writesCap) * 100))
                    : 0;
                const isTripped = app.usage.quotaTrips > 0;
                const canUpgradeTier = effectiveTier === 'free' || effectiveTier === 'starter';
                return (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-medium">Database &amp; Usage (24h)</p>
                      <Badge variant={isTripped ? 'destructive' : 'secondary'}>
                        {limits.label} tier
                      </Badge>
                    </div>
                    <div className="grid gap-3.5 rounded-lg border p-4 text-sm">
                      {isTripped ? (
                        <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                          <span>
                            This app hit its hosted limit {app.usage.quotaTrips}× in the last 24h. Upgrading raises limits automatically with no redeploy needed.
                          </span>
                        </div>
                      ) : null}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                            <Database className="size-3.5" />
                            SQLite database size
                          </span>
                          <span className="font-mono font-medium">
                            {formatMbOrGb(app.usage.maxDbSizeBytes)} / {formatMbOrGb(limits.dbCapBytes)} ({dbPct}%)
                          </span>
                        </div>
                        <Progress value={dbPct} className="h-1.5" />
                      </div>
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-muted-foreground">Rows written (24h)</span>
                          <span className="font-mono font-medium">
                            {Math.round(app.usage.rowsWritten).toLocaleString()} / {limits.writesCap.toLocaleString()} ({writesPct}%)
                          </span>
                        </div>
                        <Progress value={writesPct} className="h-1.5" />
                      </div>
                      {canUpgradeTier && isAdmin && onUpgrade ? (
                        <div className="flex items-center justify-between gap-3 pt-1 border-t">
                          <span className="text-xs text-muted-foreground">
                            Need more database storage or daily capacity?
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant={isTripped ? 'destructive' : 'default'}
                            className="shrink-0 gap-1.5 cursor-pointer"
                            onClick={() => {
                              handleClose();
                              onUpgrade();
                            }}
                          >
                            <Sparkles className="size-3.5" />
                            Upgrade plan
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })() : null}

              <div className="space-y-3">
                <p className="text-sm font-medium">Access</p>
                <div className="rounded-lg border p-4">
                  <div className="flex items-start justify-between gap-4">
                    <div className="space-y-1">
                      <Label htmlFor="public-access">Public Access</Label>
                      <p className="text-sm text-muted-foreground">
                        {isPublic
                          ? 'Anyone on the internet can view this app.'
                          : 'Only members of this workspace can access this app.'}
                        {!isAdmin ? ' Only admins can change visibility.' : ''}
                      </p>
                      <p id="public-access-note" className="text-sm text-muted-foreground">
                        {APP_VISIBILITY_SWITCH_NOTE}
                      </p>
                    </div>
                    <Switch
                      id="public-access"
                      aria-describedby="public-access-note"
                      checked={isPublic}
                      onCheckedChange={(nextIsPublic) =>
                        setDialogState((prev) => ({
                          ...prev,
                          isPublic: nextIsPublic,
                        }))
                      }
                      disabled={!isAdmin || submitting}
                    />
                  </div>
                </div>
              </div>

              <AppSecretsSection
                workspaceId={app.workspace_id}
                scriptName={app.script_name}
                active={open}
              />

              <div className="space-y-3">
                <p className="text-sm font-medium text-destructive">Danger Zone</p>
                <div className="grid gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4">
                  <div className="space-y-1">
                    <p className="text-sm font-medium">Delete App</p>
                    <p className="text-sm text-muted-foreground">
                      Permanently delete this app and its deployment. This action cannot be undone.
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    className="w-fit"
                    onClick={() =>
                      setDialogState((prev) => ({
                        ...prev,
                        confirmDeleteOpen: true,
                      }))
                    }
                    disabled={!isAdmin || deleting}
                  >
                    <Trash2 className="size-3.5" />
                    Delete App
                  </Button>
                </div>
              </div>
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={handleClose}
                disabled={submitting}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={!isAdmin || submitting}>
                {submitting ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin" />
                    Saving…
                  </>
                ) : 'Save Changes'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={(nextOpen) =>
          setDialogState((prev) => ({
            ...prev,
            confirmDeleteOpen: nextOpen,
          }))
        }
        title="Delete app?"
        description={`This will permanently remove the deployment at ${appUrl}. Any existing links to this URL will stop working. You can redeploy the app later, but it will be treated as a new deployment.`}
        confirmLabel="Delete App"
        variant="destructive"
        onConfirm={() => {
          void handleDelete();
        }}
      />
    </>
  );
}
