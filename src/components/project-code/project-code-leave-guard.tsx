import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";

type Registration = { dirty: boolean; requestLeave(): Promise<boolean> };
const guardContext = createContext({
  confirmLeave: async () => true,
  register:
    (_view: Registration): (() => void) =>
    () => {},
});

export function ProjectCodeLeaveGuardProvider({ children }: { children: ReactNode }) {
  const active = useRef<Registration | null>(null);
  const guard = useMemo(
    () => ({
      confirmLeave: async () => !active.current?.dirty || active.current.requestLeave(),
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
