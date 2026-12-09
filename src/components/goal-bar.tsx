'use client';

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, CircleAlert, CircleCheck, CirclePause, Loader2, Pause, Play, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { goalBarView, goalDisplayObjective } from '@/lib/goal-bar-state';
import type { ThreadGoal, ThreadGoalAction } from '@/lib/thread-goal';
import { cn } from '@/lib/utils';

interface GoalBarProps {
  goal: ThreadGoal;
  possiblyStalled?: boolean;
  onAction(action: ThreadGoalAction): Promise<void>;
  onDismiss(): Promise<void>;
  pendingAction: ThreadGoalAction | 'dismiss' | null;
  className?: string;
}

const tones = {
  working: { icon: Loader2, iconClass: 'animate-spin motion-reduce:animate-none text-foreground', textClass: 'text-muted-foreground' },
  needs_you: { icon: CircleAlert, iconClass: 'text-amber-600 dark:text-amber-500', textClass: 'font-medium text-amber-700 dark:text-amber-400' },
  paused: { icon: CirclePause, iconClass: 'text-muted-foreground', textClass: 'text-muted-foreground' },
  attention: { icon: CirclePause, iconClass: 'text-amber-600 dark:text-amber-500', textClass: 'font-medium text-amber-700 dark:text-amber-400' },
  done: { icon: CircleCheck, iconClass: 'text-emerald-600 dark:text-emerald-500', textClass: 'font-medium text-emerald-700 dark:text-emerald-400' },
};

const actions = {
  pause: {
    icon: Pause, label: 'Pause', ariaLabel: 'Pause goal', tooltip: 'Stop now and pause the goal. Work done so far stays.',
    className: 'h-9 w-9 shrink-0 gap-1.5 p-0 text-xs text-muted-foreground hover:text-foreground sm:h-7 sm:w-auto sm:px-2',
  },
  resume: {
    icon: Play, label: 'Resume', ariaLabel: undefined, tooltip: 'Keep working toward the goal',
    className: 'h-7 shrink-0 gap-1.5 px-2.5 text-xs text-foreground',
  },
  dismiss: {
    icon: X, label: null, ariaLabel: 'Dismiss goal', tooltip: 'Hide',
    className: 'h-7 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground',
  },
};

export function GoalBar({ goal, possiblyStalled, onAction, onDismiss, pendingAction, className }: GoalBarProps) {
  const [open, setOpen] = useState(false);
  const view = goalBarView(goal, { possiblyStalled });
  const { status, reason } = goal;
  const previous = useRef({ status, reason });
  useEffect(() => {
    if (view.autoExpand && (status !== previous.current.status || reason !== previous.current.reason)) {
      setOpen(true);
    }
    previous.current = { status, reason };
  }, [status, reason, view.autoExpand]);

  const { oneLine, full } = goalDisplayObjective(goal.objective);
  const { icon: StatusIcon, iconClass, textClass } = tones[view.tone];
  const Chevron = open ? ChevronUp : ChevronDown;
  // Keep the clicked button in place while the optimistic pause is being saved.
  const primary = pendingAction === 'pause' ? 'pause' : view.primaryAction;
  const action = primary && actions[primary];
  const secondary = view.secondaryAction;
  const disabled = pendingAction !== null;

  return (
    <Collapsible
      role="region"
      aria-label="Goal"
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      className={cn('rounded-xl border border-border/50 bg-background/95 backdrop-blur-sm shadow-sm overflow-hidden animate-in fade-in-0 slide-in-from-bottom-2 duration-200 motion-reduce:animate-none', className)}
    >
      <div className="flex items-center gap-1 pr-2">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            aria-label={open ? 'Hide goal details' : 'Show goal details'}
            className="flex min-w-0 flex-1 items-center gap-2 py-3 pl-4 pr-2 text-left text-sm hover:bg-muted/30 transition-colors cursor-pointer"
          >
            <StatusIcon className={cn('size-4 shrink-0', iconClass)} />
            <span className="shrink-0 font-medium text-foreground">Goal</span>
            {open ? <span className="flex-1" /> : <span className="min-w-0 flex-1 truncate text-muted-foreground">{oneLine}</span>}
            <span aria-live="polite" className={cn('shrink-0 text-xs', textClass)}>
              {view.statusLabel}{view.progressLabel && <span className="hidden tabular-nums text-muted-foreground font-normal sm:inline"> · {view.progressLabel}</span>}
            </span>
            <Chevron className="size-4 shrink-0 text-muted-foreground/40" />
          </button>
        </CollapsibleTrigger>
        {primary && action && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant={primary === 'resume' ? 'outline' : 'ghost'}
                size={primary === 'dismiss' ? 'icon-sm' : 'sm'}
                className={action.className}
                aria-label={action.ariaLabel}
                disabled={disabled}
                onClick={() => primary === 'dismiss' ? onDismiss() : onAction(primary)}
              >
                {pendingAction === primary
                  ? <Loader2 className="animate-spin size-3.5" />
                  : <action.icon className="size-3.5" />}
                {action.label && <span className={primary === 'pause' ? 'hidden sm:inline' : undefined}>{action.label}</span>}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{action.tooltip}</TooltipContent>
          </Tooltip>
        )}
      </div>
      <CollapsibleContent className="overflow-hidden data-[state=open]:animate-collapsible-down data-[state=closed]:animate-collapsible-up motion-reduce:animate-none">
        <div className="space-y-3 border-t border-border/50 px-4 pb-3 pt-3 text-sm">
          <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-foreground">{full}</p>
          {view.quote && <blockquote className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-amber-500/60 pl-3 text-foreground">{view.quote}</blockquote>}
          {view.summary && (
            <div className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-muted/40 px-3 py-2 text-foreground">{view.summary}</div>
          )}
          <div className="-mr-2 flex flex-wrap items-center justify-between gap-2 sm:flex-nowrap">
            <p className="text-pretty text-xs text-muted-foreground">{view.detail}</p>
            <div className="flex shrink-0 items-center gap-3">
              {secondary && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                      disabled={disabled}
                      onClick={() => onAction(secondary.action)}
                    >
                      {pendingAction === secondary.action && <Loader2 className="animate-spin size-3.5" />}
                      {secondary.label}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>camelAI will decide for itself and tell you what it chose.</TooltipContent>
                </Tooltip>
              )}
              {view.canCancel && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                      disabled={disabled}
                      onClick={() => onAction('end')}
                    >
                      {pendingAction === 'end' && <Loader2 className="animate-spin size-3.5" />}
                      Cancel goal
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Stop working toward this goal. Your chat and anything already built stay.</TooltipContent>
                </Tooltip>
              )}
            </div>
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
