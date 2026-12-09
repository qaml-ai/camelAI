import { useAuthData } from "@/hooks/use-auth-data";
import { useEffect } from "react";
import { useFetcher } from "react-router";
import type { BillingPlan } from "@/types";
import { PlanPicker, type PlanPickerCta } from "./plan-picker";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const BOOK_DEMO_URL = "https://book-demo--camelai-team-d9e.camelai.app/";

export type PlanUpgradeDialogReason = "default" | "app_limit";

interface CheckoutResponse {
  checkoutUrl?: string;
  error?: string;
}

export interface PlanUpgradeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onTopUp: () => void;
  onAddKey: () => void;
  onOpenAiSignIn: () => void;
  reason?: PlanUpgradeDialogReason;
  currentPlan?: BillingPlan | null;
}

function isSubscriptionPlan(
  value: string,
): value is "starter" | "pro" | "team" {
  return value === "starter" || value === "pro" || value === "team";
}

export function PlanUpgradeDialog({
  open,
  onOpenChange,
  onTopUp,
  onAddKey,
  onOpenAiSignIn,
  reason = "default",
  currentPlan = null,
}: PlanUpgradeDialogProps) {
  const { currentOrg } = useAuthData();
  const isAppLimit = reason === "app_limit";
  const normalizedCurrentPlan =
    currentPlan === "starter" ||
    currentPlan === "pro" ||
    currentPlan === "team" ||
    currentPlan === "enterprise"
      ? currentPlan
      : null;
  const checkoutFetcher = useFetcher<CheckoutResponse>();
  const pendingValue = String(checkoutFetcher.formData?.get("plan") ?? "");
  const pendingPlan = isSubscriptionPlan(pendingValue) ? pendingValue : null;
  const isStartingCheckout = checkoutFetcher.state !== "idle";

  useEffect(() => {
    if (checkoutFetcher.state !== "idle") return;
    const checkoutUrl = checkoutFetcher.data?.checkoutUrl;
    if (checkoutUrl) window.location.assign(checkoutUrl);
  }, [checkoutFetcher.data, checkoutFetcher.state]);

  const openAlternative = (callback: () => void) => {
    onOpenChange(false);
    callback();
  };

  const handleSelectPlan = (cta: PlanPickerCta) => {
    if (cta.kind === "subscribe") {
      if (isStartingCheckout || !currentOrg) return;
      checkoutFetcher.submit(
        { scopeOrgId: currentOrg.id, plan: cta.plan },
        {
          method: "post",
          action: "/api/billing/start-subscription",
        },
      );
      return;
    }
    if (cta.kind === "contact") {
      window.open(BOOK_DEMO_URL, "_blank", "noopener,noreferrer");
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            {isAppLimit ? "Upgrade to raise your app limits" : "Choose your plan"}
          </DialogTitle>
          <DialogDescription>
            {isAppLimit
              ? "Your hosted apps recover automatically within a minute of upgrading — no redeploy or data loss. Starter unlocks 1 GB databases & 5× daily limits; Pro unlocks 4 GB databases & 20× daily limits."
              : "You\u2019re on the Free plan — camelCode included forever. Upgrade for premium models, larger app databases, more apps, and automations."}
          </DialogDescription>
        </DialogHeader>

        {isAppLimit ? (
          <div className="grid grid-cols-2 gap-2 rounded-lg border bg-muted/40 p-3 text-xs sm:grid-cols-4">
            <div>
              <p className="font-medium text-muted-foreground">Free</p>
              <p className="mt-0.5 font-semibold">500 MB DB · 100k writes/d</p>
            </div>
            <div>
              <p className="font-medium text-muted-foreground">Starter</p>
              <p className="mt-0.5 font-semibold">1 GB DB · 500k writes/d</p>
            </div>
            <div>
              <p className="font-medium text-primary">Pro &amp; Team</p>
              <p className="mt-0.5 font-semibold">4 GB DB · 2M writes/d</p>
            </div>
            <div>
              <p className="font-medium text-muted-foreground">Enterprise</p>
              <p className="mt-0.5 font-semibold">8 GB DB · 10M writes/d</p>
            </div>
          </div>
        ) : null}

        {checkoutFetcher.data?.error ? (
          <Alert variant="destructive">
            <AlertDescription>{checkoutFetcher.data.error}</AlertDescription>
          </Alert>
        ) : null}

        <PlanPicker
          heading={null}
          showFooter={false}
          currentPlan={normalizedCurrentPlan}
          pendingPlan={isStartingCheckout ? pendingPlan : null}
          onSelectPlan={handleSelectPlan}
        />

        <div className="flex flex-wrap items-center justify-center gap-x-1 text-sm text-muted-foreground">
          <span>Not ready to subscribe?</span>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto px-1"
            onClick={() => openAlternative(onTopUp)}
          >
            Buy credits as you go
          </Button>
          <span aria-hidden="true">·</span>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto px-1"
            onClick={() => openAlternative(onAddKey)}
          >
            Add an API key
          </Button>
          <span aria-hidden="true">·</span>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto px-1"
            onClick={() => openAlternative(onOpenAiSignIn)}
          >
            Sign in with OpenAI
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
