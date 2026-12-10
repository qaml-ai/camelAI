import { useTabWorkspaceFromLoader } from "@/hooks/use-tab-workspace";
import { useAnnounceRenderedAccount, useReloadOnAccountChange } from "@/lib/account-sync.client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Outlet, redirect, useLoaderData, useNavigate } from "react-router";
import type { Route } from "./+types/_onboarding";
import { requireAuthContext } from "@/lib/auth.server";
import { getEnv } from "@/lib/cloudflare.server";
import {
  isOrgBillingAccessReady,
  resolveOrgBillingAccess,
} from "@/lib/billing.server";
import { getEffectiveLlmProviderConfig } from "@/lib/selfhost-ai-provider";
import { hasCompletedOnboarding } from "@/lib/onboarding";
import { OnboardingLayout } from "@/components/onboarding/onboarding-layout";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { trackMarketingEventOnce } from "@/lib/marketing-attribution.client";

interface OnboardingLoaderData {
  userId: string;
  orgId: string;
  workspaceId: string | null;
  userEmail: string;
  teamMode: boolean;
  onboardingComplete: boolean;
  billingAccessReady: boolean;
  emailVerificationRequired: boolean;
  emailVerified: boolean;
}

const AUTO_COMPLETE_MAX_ATTEMPTS = 3;
const AUTO_COMPLETE_RETRY_DELAY_MS = 600;

type CompleteOnboardingError = Error & { status?: number };
export type OnboardingAccessChoice = "byok" | "existing";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shouldRetryAutoComplete(error: unknown): boolean {
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? (error as { status?: number }).status
      : undefined;
  if (status == null) {
    return true;
  }
  return status === 408 || status === 429 || status >= 500;
}

function getAutoCompleteErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return "Failed to complete onboarding. Please try again.";
}

export interface OnboardingRouteContext {
  completeOnboarding: (options?: {
    accessChoice?: OnboardingAccessChoice;
  }) => Promise<void>;
  skipToChat: () => void;
  teamMode: boolean;
  onboardingComplete: boolean;
  billingAccessReady: boolean;
  userEmail: string;
  emailVerificationRequired: boolean;
  emailVerified: boolean;
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const auth = await requireAuthContext(request, context);
  const env = getEnv(context);
  const url = new URL(request.url);
  const teamMode = url.searchParams.get("team") === "1";
  const onboardingComplete = hasCompletedOnboarding(auth.onboarding);
  const emailVerificationStatus = auth.emailVerification;
  const emailVerificationRequired =
    emailVerificationStatus.required && !emailVerificationStatus.verified;
  const effectiveLlmProviderConfig = getEffectiveLlmProviderConfig(
    env,
    auth.currentOrgLlmProviderConfig,
  );
  const billingAccess = resolveOrgBillingAccess({
    env,
    org: auth.currentOrg,
    llmProviderConfig: effectiveLlmProviderConfig,
  });
  const billingAccessReady = isOrgBillingAccessReady(billingAccess);

  if (
    onboardingComplete &&
    !teamMode &&
    !emailVerificationRequired
  ) {
    throw redirect("/chat");
  }

  return {
    userId: auth.user.id,
    orgId: auth.currentOrg.id,
    workspaceId: auth.currentWorkspace?.id ?? null,
    userEmail: auth.user.email,
    teamMode,
    onboardingComplete,
    billingAccessReady,
    emailVerificationRequired,
    emailVerified: emailVerificationStatus.verified,
  } satisfies OnboardingLoaderData;
}

export default function OnboardingRoute() {
  const loaderData = useLoaderData<typeof loader>() as OnboardingLoaderData;
  useTabWorkspaceFromLoader(loaderData, loaderData.orgId, loaderData.workspaceId, loaderData.userId);
  useReloadOnAccountChange?.();
  useAnnounceRenderedAccount?.(loaderData.userId);
  const navigate = useNavigate();
  const [autoCompleteError, setAutoCompleteError] = useState<string | null>(
    null,
  );
  const [isAutoCompleting, setIsAutoCompleting] = useState(false);
  const [autoCompleteRunId, setAutoCompleteRunId] = useState(0);
  const autoCompleteRunStartedRef = useRef<number | null>(null);
  const completeOnboardingRequestRef = useRef<Promise<void> | null>(null);
  const skipToChat = useCallback(() => {
    navigate("/chat");
  }, [navigate]);

  const completeOnboarding = useCallback(
    async (options?: { accessChoice?: OnboardingAccessChoice }) => {
      if (completeOnboardingRequestRef.current) {
        return completeOnboardingRequestRef.current;
      }

      const completeRequest = (async () => {
        const response = await fetch("/api/onboarding/complete", {
          method: "POST",
          headers: options?.accessChoice
            ? { "Content-Type": "application/json" }
            : undefined,
          body: options?.accessChoice
            ? JSON.stringify({ accessChoice: options.accessChoice })
            : undefined,
        });

        if (!response.ok) {
          let errorMessage = "Failed to complete onboarding";
          try {
            const data = (await response.json()) as { error?: string; code?: string };
            if (response.status === 409 && data.code === "tab_workspace_unavailable") {
              // Reload the document so the loaders can select an accessible workspace.
              navigate(0);
              return;
            }
            if (data.error) {
              errorMessage = data.error;
            }
          } catch {
            // Ignore parse failures and keep default error message.
          }
          const error = new Error(errorMessage) as CompleteOnboardingError;
          error.status = response.status;
          throw error;
        }

        const data = (await response.json()) as {
          redirectTo?: string;
        };

        void trackMarketingEventOnce("sign_up", "onboarding-complete", {
          completion_basis: "onboarding_complete",
        });
        navigate(data.redirectTo || "/chat");
      })();

      completeOnboardingRequestRef.current = completeRequest;

      try {
        await completeRequest;
      } finally {
        completeOnboardingRequestRef.current = null;
      }
    },
    [navigate],
  );

  const needsWelcomeScreen =
    loaderData.teamMode ||
    loaderData.emailVerificationRequired ||
    !loaderData.billingAccessReady;

  const runAutoComplete = useCallback(async () => {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= AUTO_COMPLETE_MAX_ATTEMPTS; attempt += 1) {
      try {
        await completeOnboarding();
        return;
      } catch (error) {
        lastError = error;
        if (
          attempt >= AUTO_COMPLETE_MAX_ATTEMPTS ||
          !shouldRetryAutoComplete(error)
        ) {
          break;
        }
        await sleep(AUTO_COMPLETE_RETRY_DELAY_MS * attempt);
      }
    }
    throw lastError ?? new Error("Failed to complete onboarding");
  }, [completeOnboarding]);

  useEffect(() => {
    if (needsWelcomeScreen) {
      return;
    }
    if (autoCompleteRunStartedRef.current === autoCompleteRunId) {
      return;
    }
    autoCompleteRunStartedRef.current = autoCompleteRunId;

    let cancelled = false;
    setAutoCompleteError(null);
    setIsAutoCompleting(true);

    runAutoComplete()
      .catch((error) => {
        if (cancelled) {
          return;
        }
        setAutoCompleteError(getAutoCompleteErrorMessage(error));
      })
      .finally(() => {
        if (cancelled) {
          return;
        }
        setIsAutoCompleting(false);
      });

    return () => {
      cancelled = true;
    };
  }, [autoCompleteRunId, needsWelcomeScreen, runAutoComplete]);

  if (!needsWelcomeScreen) {
    if (autoCompleteError) {
      return (
        <OnboardingLayout>
          <div className="space-y-6 text-center">
            <div className="space-y-2">
              <h1 className="text-3xl font-semibold tracking-tight">
                We couldn&apos;t finish onboarding
              </h1>
              <p className="text-muted-foreground">
                Retry and we&apos;ll take you to chat.
              </p>
            </div>
            <Alert variant="destructive" className="text-left">
              <AlertDescription>{autoCompleteError}</AlertDescription>
            </Alert>
            <div className="pt-2">
              <Button
                type="button"
                size="lg"
                disabled={isAutoCompleting}
                onClick={() => {
                  setAutoCompleteRunId((previous) => previous + 1);
                }}
              >
                {isAutoCompleting ? "Retrying..." : "Try again"}
              </Button>
            </div>
          </div>
        </OnboardingLayout>
      );
    }
    return (
      <div className="flex h-[100dvh] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const contextValue: OnboardingRouteContext = {
    completeOnboarding,
    skipToChat,
    teamMode: loaderData.teamMode,
    onboardingComplete: loaderData.onboardingComplete,
    billingAccessReady: loaderData.billingAccessReady,
    userEmail: loaderData.userEmail,
    emailVerificationRequired: loaderData.emailVerificationRequired,
    emailVerified: loaderData.emailVerified,
  };

  return <Outlet context={contextValue} />;
}
