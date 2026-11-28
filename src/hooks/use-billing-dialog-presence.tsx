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
import type { PlanUpgradeDialogReason } from "@/components/billing/plan-upgrade-dialog";

interface BillingDialogPresenceContextValue {
  isSidebarBillingDialogOpen: boolean;
  setSidebarBillingDialogOpen: (open: boolean) => void;
  openPlanUpgrade: (reason?: PlanUpgradeDialogReason) => boolean;
  registerOpenPlanUpgrade: (
    handler: ((reason?: PlanUpgradeDialogReason) => void) | null,
  ) => void;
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
  const openPlanUpgradeRef = useRef<
    ((reason?: PlanUpgradeDialogReason) => void) | null
  >(null);

  const registerOpenPlanUpgrade = useCallback(
    (handler: ((reason?: PlanUpgradeDialogReason) => void) | null) => {
      openPlanUpgradeRef.current = handler;
    },
    [],
  );

  const openPlanUpgrade = useCallback((reason?: PlanUpgradeDialogReason) => {
    if (!openPlanUpgradeRef.current) return false;
    openPlanUpgradeRef.current(reason);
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
