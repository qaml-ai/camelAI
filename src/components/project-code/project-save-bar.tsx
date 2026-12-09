import { CircleCheck, CircleDot, Rocket, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export function ProjectSaveBar({ count, unsavedFile, conflict, messageAdded, layout, onDeploy, onDismiss }: {
  count: number;
  unsavedFile?: string;
  conflict: boolean;
  messageAdded: boolean;
  layout: "page" | "panel";
  onDeploy?: () => void;
  onDismiss: () => void;
}) {
  const showMessage = messageAdded && !unsavedFile;
  const status = unsavedFile
    ? `${unsavedFile} ${conflict ? "needs review" : "has unsaved edits"}`
    : "not live yet";
  const deploy = onDeploy && !showMessage && (
    <Button variant="outline" size="sm" disabled={!!unsavedFile} onClick={onDeploy}>
      <Rocket /> Ask camelCode to deploy
    </Button>
  );
  const tooltip = unsavedFile
    ? `Save or discard your edits to ${unsavedFile} first.`
    : layout === "page" && "Starts a chat that asks camelCode to deploy your changes.";
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-muted/40 px-3 text-xs">
      {unsavedFile ? (
        <CircleDot className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
      ) : (
        <CircleCheck className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
      )}
      <span role="status" className="min-w-0 flex-1 truncate text-foreground">
        {showMessage
          ? "Message added to the chat. Send it when you're ready."
          : `${count} ${count === 1 ? "file" : "files"} saved · ${status}`}
      </span>
      {deploy && tooltip ? (
        <Tooltip>
          <TooltipTrigger asChild>{unsavedFile ? <span tabIndex={0}>{deploy}</span> : deploy}</TooltipTrigger>
          <TooltipContent>{tooltip}</TooltipContent>
        </Tooltip>
      ) : deploy}
      <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={onDismiss}>
        <X />
      </Button>
    </div>
  );
}
