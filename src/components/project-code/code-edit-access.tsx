import { useId, useRef, useState } from "react";
import { Eye, Pencil } from "lucide-react";
import { formatPlanPrice } from "@/components/billing/plan-picker-content";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { CodeTreeResponse } from "@/lib/project-code";

type Access = Pick<CodeTreeResponse, "editAccess" | "canManageBilling" | "upgradeBillingMode">;
type BillingGate = Access & { editAccess: "plan" | "payment" };

export function editAccessCopy({ editAccess, canManageBilling, upgradeBillingMode, canAskCamelCode }: BillingGate & { canAskCamelCode: boolean }) {
  const alternative = canAskCamelCode ? " Until then, camelCode can make changes for you." : "";
  if (editAccess === "payment") {
    return canManageBilling ? {
      hint: "Editing is paused until the payment method is updated",
      title: "Your last payment didn't go through",
      body: "Update your payment method to edit code again." + alternative,
    } : {
      hint: "Editing is paused until an admin updates billing",
      title: "Editing is paused",
      body: "An admin needs to update your organization's billing." + alternative,
    };
  }
  const title = "Editing is on paid plans";
  const team = upgradeBillingMode === "team";
  const price = formatPlanPrice(team ? "team" : "starter");
  const body = canManageBilling
    ? `${team ? "Team plans" : "Plans"} start at ${price.amount}${price.suffix}. On Free, you can browse and download the code${canAskCamelCode ? ", or ask camelCode to make changes" : ""}.`
    : "Ask an admin to upgrade." + alternative;
  return { hint: title, title, body };
}

export function heldEditsBody({ editAccess, canManageBilling }: BillingGate) {
  const reason = editAccess === "payment"
    ? canManageBilling
      ? "Your last payment didn't go through, so they can't be saved until the payment method is updated."
      : "They can't be saved until an admin updates your organization's billing."
    : canManageBilling
      ? "Your organization is on Free now, so they can't be saved."
      : "Your organization is on Free now, so they can't be saved until an admin upgrades.";
  return reason + " They're kept in this browser until you discard them.";
}

export const billingActionLabel = (access: "plan" | "payment") => access === "plan" ? "See plans" : "Update payment method";

type CodeEditAccessProps = Access & {
  open: boolean;
  typingTarget: HTMLElement | null;
  onOpenChange(open: boolean): void;
  onSeePlans(returnFocus: HTMLElement | null): void;
  onFixPayment(): void;
  onAskCamelCode: (() => void) | null;
};

export function CodeEditAccess({
  editAccess, canManageBilling, upgradeBillingMode, open, typingTarget,
  onOpenChange, onSeePlans, onFixPayment, onAskCamelCode,
}: CodeEditAccessProps) {
  const id = useId();
  const editButton = useRef<HTMLButtonElement>(null);
  const closeReason = useRef<"dismiss" | "action" | null>(null);
  const [hintOpen, setHintOpen] = useState(false);
  if (editAccess === "allowed") return null;
  if (editAccess === "role") {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span tabIndex={0} className="flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-foreground/70">
            <Eye className="size-3" />View only
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="end">You have view access to this workspace. Ask an admin if you need to edit.</TooltipContent>
      </Tooltip>
    );
  }

  const copy = editAccessCopy({ editAccess, canManageBilling, upgradeBillingMode, canAskCamelCode: !!onAskCamelCode });
  function closeThen(action?: () => void) {
    closeReason.current = action ? "action" : "dismiss";
    setHintOpen(false);
    onOpenChange(false);
    action?.();
  }
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <span id={id + "-hint"} className="sr-only">{copy.hint}</span>
      <Tooltip open={hintOpen && !open} onOpenChange={setHintOpen}>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button ref={editButton} variant="outline" size="sm" aria-haspopup="dialog" aria-describedby={id + "-hint"}>
              <Pencil /> Edit
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="end">{copy.hint}</TooltipContent>
      </Tooltip>
      <PopoverContent
        align="end"
        sideOffset={6}
        collisionPadding={8}
        className="w-72 gap-3 p-3 shadow-lg dark:bg-muted dark:ring-foreground/15"
        aria-labelledby={id + "-title"}
        aria-describedby={id + "-body"}
        onOpenAutoFocus={event => { if (typingTarget) event.preventDefault(); }}
        onEscapeKeyDown={() => { closeReason.current = "dismiss"; }}
        onCloseAutoFocus={event => {
          if (typingTarget || closeReason.current === "action") event.preventDefault();
          if (closeReason.current === "dismiss") typingTarget?.focus();
          closeReason.current = null;
        }}
      >
        <PopoverHeader className="gap-1.5">
          <PopoverTitle id={id + "-title"}>{copy.title}</PopoverTitle>
          <PopoverDescription id={id + "-body"} className="leading-relaxed">{copy.body}</PopoverDescription>
        </PopoverHeader>
        <div className="flex flex-wrap items-center gap-1.5">
          {canManageBilling && <Button size="sm" onClick={() => closeThen(editAccess === "plan" ? () => onSeePlans(editButton.current) : onFixPayment)}>
            {billingActionLabel(editAccess)}
          </Button>}
          {onAskCamelCode && <Button size="sm" variant={canManageBilling ? "outline" : "default"} onClick={() => closeThen(onAskCamelCode)}>
            Ask camelCode
          </Button>}
          {!canManageBilling && <Button size="sm" variant={onAskCamelCode ? "ghost" : "outline"} onClick={() => closeThen()}>Got it</Button>}
        </div>
      </PopoverContent>
    </Popover>
  );
}
