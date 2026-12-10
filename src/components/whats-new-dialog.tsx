import { Fragment, useRef, type ReactNode } from "react";
import { ArrowRight, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { WaveRibbon } from "@/components/wave-ribbon";
import { ANNOUNCEMENT_DIALOG_ATTRIBUTE } from "@/lib/announcement-dialog-guard";
import type { Announcement, AnnouncementFeature } from "@/lib/announcements";

export type WhatsNewDismissMethod = "done" | "close" | "escape" | "outside";

/** Registry copy marks what the user types (`/`, `/goal`) with backticks; show it like the composer's token. */
function renderCopy(text: string): ReactNode {
  return text.split("`").map((part, index) =>
    index % 2 === 1 ? (
      <kbd key={index} className="mx-px inline-block min-w-5 rounded-md bg-foreground/10 px-1.5 text-center font-sans text-foreground">
        {part}
      </kbd>
    ) : (
      <Fragment key={index}>{part}</Fragment>
    ),
  );
}

/**
 * The one-time "What's new" dialog. Presentational: the host decides when it
 * opens and what dismissing or an action does. Same header language as the
 * camelCode welcome dialog (WaveRibbon + display face).
 */
export function WhatsNewDialog({
  open,
  announcement,
  features,
  onDismiss,
  onAction,
}: {
  open: boolean;
  announcement: Announcement;
  features: readonly AnnouncementFeature[];
  onDismiss: (method: WhatsNewDismissMethod) => void;
  onAction: (feature: AnnouncementFeature) => void;
}) {
  const dismissMethodRef = useRef<WhatsNewDismissMethod>("close");
  const note = announcement.note;
  const NoteIcon = note?.icon;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        const method = dismissMethodRef.current;
        dismissMethodRef.current = "close";
        onDismiss(method);
      }}
    >
      <DialogContent
        {...{ [ANNOUNCEMENT_DIALOG_ATTRIBUTE]: "" }}
        showCloseButton={false}
        className="max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto p-0 outline-none sm:max-w-lg"
        onOpenAutoFocus={(event) => {
          // Focus the dialog itself, not its first action: a stray Enter must
          // never navigate away, and nothing looks pre-selected.
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus();
        }}
        onEscapeKeyDown={() => {
          dismissMethodRef.current = "escape";
        }}
        onPointerDownOutside={() => {
          dismissMethodRef.current = "outside";
        }}
      >
        <div className="relative h-32 shrink-0 overflow-hidden rounded-t-xl">
          <WaveRibbon className="absolute inset-0" speed={2.5} scale={0.4} />
          <div className="absolute inset-0 flex items-center px-6">
            <DialogTitle className="font-[family-name:var(--font-display)] text-3xl font-normal italic tracking-tight">
              {announcement.title}
            </DialogTitle>
          </div>
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="absolute top-3 right-3 z-10 size-9 rounded-full bg-background/85 backdrop-blur-sm hover:bg-background sm:size-8 dark:hover:bg-background"
              onClick={() => {
                dismissMethodRef.current = "close";
              }}
            >
              <XIcon />
              <span className="sr-only">Close</span>
            </Button>
          </DialogClose>
        </div>

        <div className="px-6 pt-2 pb-6">
          <DialogDescription className="text-balance text-sm/snug text-muted-foreground">
            {announcement.intro}
          </DialogDescription>

          <ul className="mt-5 space-y-5">
            {features.map((feature) => {
              const Icon = feature.icon;
              return (
                <li key={feature.id} className="flex gap-3">
                  <span
                    aria-hidden="true"
                    className="flex size-8 shrink-0 items-center justify-center rounded-lg border bg-muted/50 text-foreground"
                  >
                    <Icon className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm/snug font-medium">{feature.title}</p>
                    <p className="mt-0.5 text-pretty text-sm/snug text-muted-foreground">
                      {renderCopy(feature.body)}
                    </p>
                    <button
                      type="button"
                      className="group/action mt-1.5 -ml-1 inline-flex cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-sm/snug text-foreground/80 outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                      onClick={() => onAction(feature)}
                    >
                      {feature.action.label}
                      <ArrowRight
                        aria-hidden="true"
                        className="size-3.5 transition-transform group-hover/action:translate-x-0.5"
                      />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>

          {note && NoteIcon ? (
            <div className="mt-5 flex gap-3 border-t pt-4 text-xs/snug text-muted-foreground">
              <span aria-hidden="true" className="flex w-8 shrink-0 justify-center pt-px">
                <NoteIcon className="size-3.5" />
              </span>
              <p className="min-w-0 flex-1 text-pretty">{renderCopy(note.text)}</p>
            </div>
          ) : null}

          <div className="mt-6 flex justify-end">
            <DialogClose asChild>
              <Button
                type="button"
                className="w-full sm:w-auto sm:min-w-20"
                onClick={() => {
                  dismissMethodRef.current = "done";
                }}
              >
                Got it
              </Button>
            </DialogClose>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
