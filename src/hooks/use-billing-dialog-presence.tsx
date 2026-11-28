"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

interface BillingDialogPresenceContextValue {
  isSidebarBillingDialogOpen: boolean;
  setSidebarBillingDialogOpen: (open: boolean) => void;
  openPlanUpgrade: () => boolean;
  registerOpenPlanUpgrade: (handler: (() => void) | null) => void;
}

const BillingDialogPresenceContext =
  createContext<BillingDialogPresenceContextValue>({
    isSidebarBillingDialogOpen: false,
    setSidebarBillingDialogOpen: () => {},
    openPlanUpgrade: () => false,
    registerOpenPlanUpgrade: () => {},
  });

export function BillingDialogPresenceProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [isSidebarBillingDialogOpen, setSidebarBillingDialogOpen] =
    useState(false);
  const openPlanUpgradeRef = useRef<(() => void) | null>(null);

  const registerOpenPlanUpgrade = useCallback((handler: (() => void) | null) => {
    openPlanUpgradeRef.current = handler;
  }, []);

  const openPlanUpgrade = useCallback(() => {
    if (!openPlanUpgradeRef.current) return false;
    openPlanUpgradeRef.current();
    return true;
  }, []);

  const value = useMemo(
    () => ({
      isSidebarBillingDialogOpen,
      setSidebarBillingDialogOpen,
      openPlanUpgrade,
      registerOpenPlanUpgrade,
    }),
    [isSidebarBillingDialogOpen, openPlanUpgrade, registerOpenPlanUpgrade],
  );

  return (
    <BillingDialogPresenceContext.Provider value={value}>
      {children}
    </BillingDialogPresenceContext.Provider>
  );
}

export function useBillingDialogPresence(): BillingDialogPresenceContextValue {
  return useContext(BillingDialogPresenceContext);
}
