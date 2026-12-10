import { Eye } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useBillingDialogPresence } from "@/hooks/use-billing-dialog-presence";
import type { CodeTreeResponse } from "@/lib/project-code";

export function CodeEditAccess({ editAccess, canManageBilling }: Pick<CodeTreeResponse, "editAccess" | "canManageBilling">) {
  const { openPlanUpgrade } = useBillingDialogPresence();
  if (editAccess === "allowed") return null;

  const chip = (
    <span tabIndex={editAccess === "role" ? 0 : undefined} className="flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
      <Eye className="size-3" />View only
    </span>
  );
  if (editAccess === "role") {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{chip}</TooltipTrigger>
        <TooltipContent>You have view-only access to this workspace, so you can look at files but not change them.</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <div className="flex items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground">
      {chip}
      <span>Editing is on paid plans.</span>
      {canManageBilling ? (
        <Button size="sm" variant="outline" onClick={() => openPlanUpgrade()}>Upgrade</Button>
      ) : (
        <span>Ask an admin to upgrade.</span>
      )}
    </div>
  );
}
