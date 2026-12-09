import { lazy, Suspense } from "react";
import type { AppCodeViewProps } from "./app-code-view";
import type { ProjectCodeViewProps } from "./project-code-view";
import { ProjectCodeViewSkeleton } from "./code-view-state";
export { ProjectCodeLeaveGuardProvider, useProjectCodeLeaveGuard } from "./project-code-leave-guard";

const Project = lazy(() => import("./project-code-view"));
const App = lazy(() => import("./app-code-view"));
export function LazyProjectCodeView(props: ProjectCodeViewProps) {
  return (
    <Suspense fallback={<ProjectCodeViewSkeleton />}>
      <Project {...props} />
    </Suspense>
  );
}
export function LazyAppCodeView(props: AppCodeViewProps) {
  return (
    <Suspense fallback={<ProjectCodeViewSkeleton />}>
      <App {...props} />
    </Suspense>
  );
}
