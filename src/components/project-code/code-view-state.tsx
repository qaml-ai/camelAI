import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export const codeLoadError = "Your app isn't affected. Check your connection and try again.";

export function CodeViewState({
  icon: Icon,
  title,
  description,
  action,
}: {
  icon: LucideIcon;
  title: string;
  description: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 py-10 text-center">
      <div className="flex size-10 items-center justify-center rounded-full bg-muted">
        <Icon className="size-5 text-muted-foreground" />
      </div>
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="max-w-xs text-balance text-xs leading-5 text-muted-foreground">{description}</p>
      {action}
    </div>
  );
}

export function CodeTreeSkeleton() {
  return (
    <div className="space-y-2.5 p-3" aria-hidden="true">
      {[70, 55, 80, 45, 60, 75, 50, 65, 40].map((width, i) => (
        <div key={width} className={i % 2 ? "pl-6" : "pl-3"}>
          <Skeleton className="h-3.5 rounded" style={{ width: width + "%" }} />
        </div>
      ))}
    </div>
  );
}

export function CodeEditorSkeleton() {
  return (
    <div className="space-y-2 p-4" aria-hidden="true">
      {[42, 60, 35, 68, 75, 40, 32, 55, 48, 63, 28, 38].map((width) => (
        <div key={width} className="flex gap-3">
          <Skeleton className="h-3.5 w-6" />
          <Skeleton className="h-3.5" style={{ width: width + "%" }} />
        </div>
      ))}
    </div>
  );
}

export function ProjectCodeViewSkeleton({ layout = "panel" }: { layout?: "page" | "panel" }) {
  return (
    <div className="@container flex h-full min-h-0 flex-1 overflow-hidden">
      <div className={cn("hidden shrink-0 border-r @min-[560px]:block", layout === "page" ? "w-64" : "w-52")}>
        <div className="flex h-10 items-center gap-1 border-b px-2">
          <Skeleton className="h-7 flex-1 rounded-md" />
          <Skeleton className="size-6" />
        </div>
        <CodeTreeSkeleton />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex h-10 items-center border-b px-2">
          <Skeleton className="h-3.5 w-40" />
        </div>
        <CodeEditorSkeleton />
      </div>
    </div>
  );
}
