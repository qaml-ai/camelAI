import { useCallback, useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { ChevronDown, Globe, Loader2, Lock } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  APP_VISIBILITY_MENU_NOTE,
  appVisibilitySavedMessage,
  buildSetAppPublicPayload,
} from "@/lib/app-visibility";
import { useSettledFetcherResult } from "@/hooks/use-settled-fetcher-result";
import { cn } from "@/lib/utils";

interface ShareStatusButtonProps {
  threadId?: string;
  orgId: string;
  workspaceId: string;
  scriptName: string;
  isPublic: boolean;
  isAdmin: boolean;
  disabled?: boolean;
  onStatusChange?: (isPublic: boolean) => void;
}

export function ShareStatusButton({
  threadId,
  orgId,
  workspaceId,
  scriptName,
  isPublic,
  isAdmin,
  disabled,
  onStatusChange,
}: ShareStatusButtonProps) {
  const fetcher = useFetcher<{ success?: boolean; isPublic?: boolean; error?: string }>();
  const visibility = useFetcher<{ is_public?: boolean; can_change?: boolean }>();
  const [confirmedIsPublic, setConfirmedIsPublic] = useState<boolean | null>(null);
  const canChange = typeof visibility.data?.can_change === "boolean" ? visibility.data.can_change : isAdmin;
  const load = visibility.load;
  const reloadVisibility = useCallback(() => {
    void load(`/api/workspaces/${encodeURIComponent(workspaceId)}/apps/${encodeURIComponent(scriptName)}/visibility`);
  }, [load, workspaceId, scriptName]);
  useEffect(reloadVisibility, [reloadVisibility]);

  const previousProp = useRef(isPublic);
  const notifiedValue = useRef<boolean | null>(null);
  useEffect(() => {
    if (previousProp.current === isPublic) return;
    previousProp.current = isPublic;
    if (notifiedValue.current !== isPublic) reloadVisibility();
    notifiedValue.current = null;
  }, [isPublic, reloadVisibility]);

  function notifyStatus(value: boolean) {
    if (onStatusChange) {
      notifiedValue.current = value === isPublic ? null : value;
      onStatusChange(value);
    }
  }

  const pendingValueRef = useRef<boolean | null>(null);
  const isPending = fetcher.state !== "idle";
  const savedValue = typeof fetcher.data?.isPublic === "boolean" ? fetcher.data.isPublic : pendingValueRef.current;
  const confirmedSave = fetcher.data?.success && pendingValueRef.current !== null ? savedValue : null;
  // While saving, name the change in progress rather than a state that is not true yet.
  const savingIsPublic = isPending && fetcher.formData ? fetcher.formData.get("isPublic") === "true" : null;
  const optimisticIsPublic = savingIsPublic ?? confirmedSave ?? confirmedIsPublic ?? isPublic;

  useSettledFetcherResult(fetcher.state, fetcher.data, (result) => {
    pendingValueRef.current = null;
    if (result.success && confirmedSave !== null) {
      setConfirmedIsPublic(confirmedSave);
      notifyStatus(confirmedSave);
      // Bottom right: the default corner covers the preview toolbar and this button.
      toast.success(appVisibilitySavedMessage(scriptName, confirmedSave), { position: "bottom-right" });
    } else if (result.error) {
      toast.error(result.error, { position: "bottom-right" });
      reloadVisibility();
    }
  });

  // A save and its loader revalidation can settle together. Apply the save
  // once in that case. A later visibility load can supersede it.
  useSettledFetcherResult(isPending ? "loading" : visibility.state, visibility.data, (result) => {
    if (confirmedSave !== null || typeof result.is_public !== "boolean") return;
    setConfirmedIsPublic(result.is_public);
    if (result.is_public !== isPublic) notifyStatus(result.is_public);
  });

  const handleChange = (value: string) => {
    if (!canChange || disabled || isPending) return;
    if (!scriptName) return;

    const nextIsPublic = value === "true";
    if (nextIsPublic === optimisticIsPublic) return;

    pendingValueRef.current = nextIsPublic;
    fetcher.submit(
      buildSetAppPublicPayload({
        scopeOrgId: orgId,
        scopeWorkspaceId: workspaceId,
        scriptName,
        isPublic: nextIsPublic,
        threadId,
      }),
      { method: "POST", action: "/apps" },
    );
  };

  return (
    <DropdownMenu onOpenChange={(open) => { if (open) reloadVisibility(); }}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled || isPending}
              aria-busy={isPending || undefined}
              className={cn(
                "h-6 gap-1.5 rounded-md border px-2 text-xs font-medium",
                savingIsPublic !== null
                  ? "border-border text-foreground disabled:opacity-100"
                  : optimisticIsPublic
                    ? "border-primary/20 bg-primary/5 text-primary hover:bg-primary/10 dark:border-primary/30 dark:bg-primary/10 dark:text-primary dark:hover:bg-primary/20"
                    : "border-border text-muted-foreground hover:bg-muted/50 hover:text-foreground",
              )}
            >
              {savingIsPublic !== null ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : optimisticIsPublic ? (
                <Globe className="h-3.5 w-3.5" />
              ) : (
                <Lock className="h-3.5 w-3.5" />
              )}
              {savingIsPublic !== null
                ? savingIsPublic ? "Making public…" : "Making private…"
                : optimisticIsPublic ? "Public" : "Private"}
              {savingIsPublic === null ? <ChevronDown className="h-3 w-3 opacity-60" /> : null}
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{isPending ? "Updating visibility…" : "Update visibility"}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel>Visibility</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={optimisticIsPublic ? "true" : "false"}
          onValueChange={handleChange}
        >
          <DropdownMenuRadioItem
            value="false"
            disabled={!canChange || disabled || isPending}
            className="items-start"
          >
            <div className="flex flex-col gap-0.5">
              <span className="font-medium">Private</span>
              <span className="text-muted-foreground text-[10px]">
                Only workspace members can view
              </span>
            </div>
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem
            value="true"
            disabled={!canChange || disabled || isPending}
            className="items-start"
          >
            <div className="flex flex-col gap-0.5">
              <span className="font-medium">Public</span>
              <span className="text-muted-foreground text-[10px]">
                Anyone with the link can view
              </span>
            </div>
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <p className="px-2 py-1.5 text-[10px] leading-snug text-muted-foreground">
          {APP_VISIBILITY_MENU_NOTE}
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
