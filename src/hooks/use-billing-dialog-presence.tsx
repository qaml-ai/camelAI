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

export type PlanUpgradeOptions = { returnTo?: string; billingMode?: "individual" | "team"; returnFocus?: HTMLElement | null };
type OpenPlanUpgrade = (reason?: PlanUpgradeDialogReason, options?: PlanUpgradeOptions) => void;

interface BillingDialogPresenceContextValue {
  isSidebarBillingDialogOpen: boolean;
  setSidebarBillingDialogOpen: (open: boolean) => void;
  openPlanUpgrade: (reason?: PlanUpgradeDialogReason, options?: PlanUpgradeOptions) => boolean;
  registerOpenPlanUpgrade: (handler: OpenPlanUpgrade | null) => void;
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
  const openPlanUpgradeRef = useRef<OpenPlanUpgrade | null>(null);

  const registerOpenPlanUpgrade = useCallback(
    (handler: OpenPlanUpgrade | null) => {
      openPlanUpgradeRef.current = handler;
    },
    [],
  );

  const openPlanUpgrade = useCallback((reason?: PlanUpgradeDialogReason, options?: PlanUpgradeOptions) => {
    if (!openPlanUpgradeRef.current) return false;
    openPlanUpgradeRef.current(reason, options);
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
