import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";

type Registration = { dirty: boolean; requestLeave(beforeDiscard?: () => boolean): Promise<boolean> };
const guardContext = createContext({
  confirmLeave: async (_beforeDiscard?: () => boolean) => true,
  register:
    (_view: Registration): (() => void) =>
    () => {},
});

export function ProjectCodeLeaveGuardProvider({ children }: { children: ReactNode }) {
  const active = useRef<Registration | null>(null);
  const guard = useMemo(
    () => ({
      confirmLeave: async (beforeDiscard?: () => boolean) => !active.current?.dirty || active.current.requestLeave(beforeDiscard),
      register(view: Registration) {
        active.current = view;
        return () => {
          if (active.current === view) active.current = null;
        };
      },
    }),
    [],
  );
  return <guardContext.Provider value={guard}>{children}</guardContext.Provider>;
}

export function useProjectCodeLeaveGuard() {
  return useContext(guardContext);
}

export function useRegisterProjectCodeView({ dirty, requestLeave }: Registration) {
  const guard = useProjectCodeLeaveGuard();
  useLayoutEffect(() => guard.register({ dirty, requestLeave }), [guard, dirty, requestLeave]);
}
