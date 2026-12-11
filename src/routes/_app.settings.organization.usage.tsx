import { staleScopeResponse } from "@/lib/settings-scope";
import { useEffect, useState } from "react";
import {
  Link,
  redirect,
  useActionData,
  useFetcher,
  useLoaderData,
  useNavigate,
  useSearchParams,
} from "react-router";
import type { Route } from "./+types/_app.settings.organization.usage";
import {
  requireAuthContext,
  requireOrgAdmin,
  getAuthEnv,
} from "@/lib/auth.server";
import { getEnv } from "@/lib/cloudflare.server";
import { useBillingDialogPresence } from "@/hooks/use-billing-dialog-presence";
import { Badge } from "@/components/ui/badge";
import { AlertTriangle, Sparkles } from "lucide-react";
import {
  queryDynamicAppUsage,
  type DynamicAppUsageSummary,
} from "../../workers/main/src/dynamic-usage-analytics";
import { orgBillingToQuotaTier } from "../../workers/main/src/dynamic-worker-registry";
import {
  evaluateAppQuotaHealth,
  extractShortScriptName,
  formatBytesShort,
  formatCountShort,
  quotaTierDisplayLabel,
  resolveAppUsageDataset,
} from "../../workers/main/src/app-quota-alert-types";
import { quotaLimitsForTier } from "../../workers/dispatcher/src/dynamic/quota-policy";
import {
  createCreditsCheckoutSession,
  fetchConfiguredCreditPacks,
  getOrgBillingOverview,
  getStripeSubscriptionSummary,
  isStripeBillingConfigured,
  StripeRequestError,
} from "@/lib/billing.server";
import {
  formatCreditBalance,
  formatCreditsFromUsd,
} from "@/lib/billing";
import {
  canBuyCreditsForBillingState,
  formatTopUpCreditPacks,
} from "@/lib/billing-credit-packs";
import { BYOK_PROVIDERS } from "@/lib/byok-providers";
import { getCreditPeriodLabel } from "@/lib/credit-period-label";
import {
  formatDate,
  formatDateTime,
  formatInteger,
  useHydratedTimeZone,
} from "@/lib/hydration-safe-datetime";
import { buildPublicLlmProviderConfig } from "@/lib/llm-provider-config";
import { getSelfhostAiProviderPublicConfig } from "@/lib/selfhost-ai-provider";
import { usageLogLabel } from "@/lib/usage-log-labels";
import { isSelfhostRuntime } from "@/lib/selfhost-runtime";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { SettingsHeader } from "@/components/settings/settings-header";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  TopUpDialog,
  type TopUpDialogPack,
} from "@/components/billing/top-up-dialog";
import type { LlmProvider } from "@/types";

interface UsageLogEntry {
  id: number;
  model: string;
  provider: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  duration_ms: number;
  created_at_ms: number;
  usage_kind?: string | null;
}

const CREDIT_PERIOD_LABELS = {
  resets: "Resets",
  trial_ends: "Trial ends",
  plan_ends: "Plan ends",
};

export function meta() {
  return [
    { title: "Usage - Settings - camelAI" },
    {
      name: "description",
      content: "Track camelAI credit consumption.",
    },
  ];
}

function getByokProviderLabel(provider: LlmProvider): string {
  if (
    provider === "anthropic" ||
    provider === "openai" ||
    provider === "openrouter" ||
    provider === "bedrock"
  ) {
    return BYOK_PROVIDERS[provider].label;
  }
  return provider;
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const authContext = await requireAuthContext(request, context);
  const env = getEnv(context);
  const orgId = authContext.currentOrg.id;

  const currentUserOrg = authContext.orgs.find((o) => o.org_id === orgId);
  const isOrgAdmin =
    currentUserOrg?.role === "owner" || currentUserOrg?.role === "admin";
  const selfhostRuntime = isSelfhostRuntime(env);

  const stripeConfigured = !selfhostRuntime && isStripeBillingConfigured(env);

  const appUsageDataset = resolveAppUsageDataset(env);
  const orgQuotaTier = orgBillingToQuotaTier(
    authContext.currentOrg.billing_plan,
    authContext.currentOrg.billing_status,
  );

  const [
    overview,
    subscription,
    log,
    creditPacks,
    llmProviderConfig,
    hostedAppUsage,
  ] = await Promise.all([
    getOrgBillingOverview(env, authContext.currentOrg).catch(() => null),
    stripeConfigured
      ? getStripeSubscriptionSummary(env, authContext.currentOrg).catch(
          (error) => {
            console.error("Failed to load Stripe subscription summary for Usage", {
              orgId,
              errorName: error instanceof Error ? error.name : "UnknownError",
              status: error instanceof StripeRequestError ? error.status : undefined,
            });
            return null;
          },
        )
      : Promise.resolve(null),
    (async () => {
      try {
        const authEnv = getAuthEnv(env);
        const orgStub = authEnv.ORG.get(authEnv.ORG.idFromName(orgId));
        return (await orgStub.getUsageLog({ limit: 20 })) as {
          entries: UsageLogEntry[];
        };
      } catch {
        return null;
      }
    })(),
    stripeConfigured
      ? fetchConfiguredCreditPacks(env).catch(() => [])
      : Promise.resolve([]),
    (async () => {
      try {
        const selfhostConfig = getSelfhostAiProviderPublicConfig(env);
        if (selfhostConfig) return selfhostConfig;
        const record = authContext.currentOrgLlmProviderConfig;
        if (!record) return null;
        return await buildPublicLlmProviderConfig(
          record,
          env,
        );
      } catch {
        return null;
      }
    })(),
    (async (): Promise<DynamicAppUsageSummary[]> => {
      if (selfhostRuntime || !appUsageDataset || !env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) {
        return [];
      }
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race<DynamicAppUsageSummary[]>([
          queryDynamicAppUsage(
            {
              accountId: env.CF_ACCOUNT_ID,
              apiToken: env.CF_API_TOKEN,
              dataset: appUsageDataset,
            },
            { orgId, windowHours: 24, limit: 50 },
          ),
          new Promise<DynamicAppUsageSummary[]>((resolve) => {
            timeoutId = setTimeout(() => resolve([]), 2500);
          }),
        ]);
      } catch {
        return [];
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      }
    })(),
  ]);

  return {
    orgId: authContext.currentOrg.id,
    orgName: authContext.currentOrg.name,
    orgQuotaTier,
    overview,
    subscription: subscription
      ? {
          status: subscription.status,
          trial_end_ms: subscription.trial_end_ms,
          is_canceling: subscription.is_canceling,
          cancellation_date_ms: subscription.cancellation_date_ms,
          current_period_end_ms: subscription.current_period_end_ms,
        }
      : null,
    nowMs: Date.now(),
    log,
    hostedAppUsage,
    stripeConfigured,
    selfhostRuntime,
    isOrgAdmin,
    creditPacks: formatTopUpCreditPacks(creditPacks),
    llmProviderConfig,
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const authContext = await requireAuthContext(request, context);
  const formData = await request.formData();
  const stale = staleScopeResponse(formData, { orgId: authContext.currentOrg.id });
  if (stale) return stale;
  await requireOrgAdmin(request, context, authContext.currentOrg.id);
  const env = getEnv(context);
  if (isSelfhostRuntime(env)) {
    return { error: "Credit checkout is disabled in self-host mode." };
  }
  const intent = String(formData.get("intent") || "");

  const successUrl = new URL(
    "/settings/organization/usage?checkout=success",
    request.url,
  ).toString();
  const cancelUrl = new URL(
    "/settings/organization/usage?checkout=cancelled",
    request.url,
  ).toString();

  switch (intent) {
    case "buyCredits": {
      const selectedPriceId = String(formData.get("priceId") || "");
      const url = await createCreditsCheckoutSession({
        env,
        org: authContext.currentOrg,
        customerEmail: authContext.user.email,
        successUrl,
        cancelUrl,
        priceId: selectedPriceId,
      });
      if (request.headers.get("Sec-Fetch-Mode") === "navigate") return redirect(url, 303);
      return { checkoutUrl: url };
    }
    default:
      return { error: "Unknown usage action" };
  }
}

export default function OrganizationUsagePage() {
  const {
    orgId,
    orgName,
    orgQuotaTier,
    overview,
    subscription,
    nowMs,
    log,
    hostedAppUsage,
    stripeConfigured,
    selfhostRuntime,
    isOrgAdmin,
    creditPacks,
    llmProviderConfig,
  } = useLoaderData<typeof loader>();

  const navigate = useNavigate();
  const { openPlanUpgrade } = useBillingDialogPresence();
  const topUpFetcher = useFetcher<{ error?: string; checkoutUrl?: string }>();
  const actionData = useActionData<{ error?: string }>();
  const error = topUpFetcher.data?.error ?? actionData?.error;
  useEffect(() => {
    if (topUpFetcher.state === "idle" && topUpFetcher.data?.checkoutUrl) window.location.assign(topUpFetcher.data.checkoutUrl);
  }, [topUpFetcher.state, topUpFetcher.data]);
  const timeZone = useHydratedTimeZone();
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const topUpSubmitting = topUpFetcher.state !== "idle";

  const handleUpgradeClick = () => {
    if (!openPlanUpgrade("app_limit")) {
      navigate("/settings/organization/billing");
    }
  };

  useEffect(() => {
    if (selfhostRuntime) return;
    if (searchParams.get("action") !== "topup") return;
    setTopUpOpen(true);
    setSearchParams({}, { replace: true });
  }, [searchParams, selfhostRuntime, setSearchParams]);

  if (!overview) {
    return (
      <div className="space-y-6">
        <SettingsHeader
          title="Usage"
          description={
            selfhostRuntime
              ? `Track local AI provider usage for ${orgName}.`
              : `Track camelAI credit consumption for ${orgName}.`
          }
        />
        <Separator />
        <p className="text-sm text-muted-foreground">
          Usage data could not be loaded right now. Try refreshing the page.
        </p>
      </div>
    );
  }

  const isEnterprise = overview.billing_status === "enterprise";
  const billingPlan = overview.billing_plan;
  const canTopUpCredits = canBuyCreditsForBillingState(overview);

  const totalLimitCents = overview.total_credit_limit_cents;
  const usageCents = overview.chargeable_usage_cents;
  const availableCents = overview.available_credits_cents;
  const usagePercent =
    totalLimitCents > 0 ? Math.min(100, (usageCents / totalLimitCents) * 100) : 0;

  const creditPeriodLabel = getCreditPeriodLabel(
    billingPlan,
    overview.billing_status,
    subscription,
    nowMs,
    (timestampMs) => formatDate(timestampMs, timeZone),
  );

  const topUpUnavailable =
    !stripeConfigured || creditPacks.length === 0 || !canTopUpCredits;
  const topUpDisabled = topUpUnavailable || topUpSubmitting;
  const topUpPacks: TopUpDialogPack[] = creditPacks;

  function handleTopUpClick() {
    if (topUpPacks.length === 1) {
      topUpFetcher.submit(
        { scopeOrgId: orgId, intent: "buyCredits", priceId: topUpPacks[0].id },
        { method: "post" },
      );
      return;
    }
    setTopUpOpen(true);
  }

  return (
    <div className="space-y-6">
      <SettingsHeader
        title="Usage"
        description={
          selfhostRuntime
            ? `Track local AI provider usage for ${orgName}.`
            : `Track camelAI credit consumption for ${orgName}.`
        }
      />
      <Separator />

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

      {selfhostRuntime ? (
        <section className="space-y-3">
          <h2 className="text-base font-semibold">Self-host provider</h2>
          <div className="space-y-1">
            <p className="text-3xl font-semibold">Billing disabled</p>
            <p className="text-sm text-muted-foreground">
              This self-host install does not enforce camelAI plans, credits, or
              Stripe checkout.
            </p>
            {llmProviderConfig ? (
              <p className="text-sm text-muted-foreground">
                Using {getByokProviderLabel(llmProviderConfig.provider)} from
                the self-host environment.
              </p>
            ) : null}
          </div>
        </section>
      ) : (
      <section className="space-y-3">
        <h2 className="text-base font-semibold">Credit balance</h2>
        {isEnterprise ? (
          <div className="space-y-1">
            <p className="text-3xl font-semibold">Enterprise</p>
            <p className="text-sm text-muted-foreground">
              Hosted usage and tool calls are billed outside camelAI credits
              for this organization.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="space-y-1">
              <p className="text-3xl font-semibold">
                {formatCreditBalance(availableCents)}
              </p>
              <p className="text-sm text-muted-foreground">
                {billingPlan === "payg"
                  ? "Available credits"
                  : "Available this billing period"}
              </p>
            </div>
            <Progress value={usagePercent} className="h-2" />
            <p className="text-sm text-muted-foreground">
              {(usageCents / 100).toFixed(2)} used of{" "}
              {formatCreditBalance(totalLimitCents)}.
              {creditPeriodLabel
                ? ` ${CREDIT_PERIOD_LABELS[creditPeriodLabel.kind]} ${creditPeriodLabel.date}.`
                : ""}
            </p>
            <p className="text-sm text-muted-foreground">
              Credits pay for hosted LLM calls and the web searches they make.
              Turns that run on your own LLM key use no credits.
            </p>
            {llmProviderConfig ? (
              <p className="text-sm text-muted-foreground">
                Using your{" "}
                {getByokProviderLabel(llmProviderConfig.provider)} key for LLM
                turns.{" "}
                <Link
                  to="/settings/organization/ai-provider"
                  className="text-primary hover:underline"
                >
                  Manage in AI Provider →
                </Link>
              </p>
            ) : null}
          </div>
        )}
      </section>
      )}

      {!selfhostRuntime ? (() => {
        const tierLimits = quotaLimitsForTier(orgQuotaTier);
        const tierLabel = quotaTierDisplayLabel(orgQuotaTier);
        const canUpgradeApps =
          isOrgAdmin && (orgQuotaTier === "free" || orgQuotaTier === "starter");
        const hasAnyAppAlert = hostedAppUsage.some(
          (row) => evaluateAppQuotaHealth(row, orgQuotaTier).status !== "ok",
        );
        return (
          <>
            <Separator />
            <section className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <h2 className="text-base font-semibold">
                      Hosted apps &amp; databases (24h)
                    </h2>
                    <Badge variant="secondary">{tierLabel} tier</Badge>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {tierLimits
                      ? `Per-app database limit: ${formatBytesShort(tierLimits.maxDbSizeBytes)} · Daily writes: ${formatCountShort(tierLimits.maxRowsWrittenPerDay)}/day · Daily reads: ${formatCountShort(tierLimits.maxRowsReadPerDay)}/day.`
                      : "Custom unlimited hosted app database and usage quotas."}
                  </p>
                </div>
                {canUpgradeApps ? (
                  <Button
                    type="button"
                    size="sm"
                    variant={hasAnyAppAlert ? "destructive" : "default"}
                    className="gap-1.5 cursor-pointer"
                    onClick={handleUpgradeClick}
                  >
                    <Sparkles className="size-3.5" />
                    Upgrade plan
                  </Button>
                ) : null}
              </div>

              {hostedAppUsage.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No hosted app database activity recorded in the last 24 hours.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>App</TableHead>
                      <TableHead>Database size</TableHead>
                      <TableHead>Writes (24h)</TableHead>
                      <TableHead>Reads (24h)</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {hostedAppUsage.map((row) => {
                      const health = evaluateAppQuotaHealth(row, orgQuotaTier);
                      const shortName = extractShortScriptName(row.dispatchScriptName);
                      return (
                        <TableRow key={row.dispatchScriptName}>
                          <TableCell className="font-medium text-xs">
                            {shortName}
                          </TableCell>
                          <TableCell className="min-w-[160px]">
                            <div className="space-y-1">
                              <div className="flex items-center justify-between text-xs font-mono">
                                <span>{formatBytesShort(row.maxDbSizeBytes)}</span>
                                {health.dbCapBytes > 0 ? (
                                  <span className="text-muted-foreground">
                                    / {formatBytesShort(health.dbCapBytes)} ({Math.min(health.dbPercent, 100)}%)
                                  </span>
                                ) : null}
                              </div>
                              {health.dbCapBytes > 0 ? (
                                <Progress
                                  value={Math.min(100, health.dbPercent)}
                                  className="h-1.5"
                                />
                              ) : null}
                            </div>
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground">
                            {formatCountShort(row.rowsWritten)}
                            {health.rowsWrittenCap > 0
                              ? ` / ${formatCountShort(health.rowsWrittenCap)}`
                              : ""}
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground">
                            {formatCountShort(row.rowsRead)}
                          </TableCell>
                          <TableCell>
                            {health.status === "limit_hit" ? (
                              <Badge variant="destructive" className="gap-1 text-[11px]">
                                <AlertTriangle className="size-3" />
                                Limit hit ({Math.round(row.quotaTrips)}×)
                              </Badge>
                            ) : health.status === "near_limit" ? (
                              <Badge
                                variant="outline"
                                className="border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300 text-[11px]"
                              >
                                Near limit
                              </Badge>
                            ) : (
                              <Badge variant="secondary" className="text-[11px]">
                                Healthy
                              </Badge>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </section>
          </>
        );
      })() : null}

      {!selfhostRuntime && !isEnterprise && isOrgAdmin ? (
        <>
          <Separator />
          <section className="space-y-3">
            <h2 className="text-base font-semibold">Top up</h2>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <p className="text-sm text-muted-foreground">
                Top up any time. Credits never expire and roll over alongside
                any monthly included balance.
              </p>
              <Button
                type="button"
                onClick={handleTopUpClick}
                disabled={topUpDisabled}
              >
                {topUpSubmitting ? "Opening Stripe…" : "Top up credits"}
              </Button>
            </div>
            {topUpUnavailable ? (
              <p className="text-xs text-muted-foreground">
                {!canTopUpCredits
                  ? "Choose Pay as you go or an active subscription before buying credits."
                  : "Top-up is not configured yet."}
              </p>
            ) : null}
            {topUpPacks.length > 0 ? (
              <TopUpDialog
                orgId={orgId}
                open={topUpOpen}
                onOpenChange={setTopUpOpen}
                packs={topUpPacks}
              />
            ) : null}
          </section>
        </>
      ) : null}

      {log && log.entries.length > 0 ? (
        <>
          <Separator />
          <section className="space-y-3">
            <h2 className="text-base font-semibold">Recent requests</h2>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Model or tool</TableHead>
                  <TableHead>Input</TableHead>
                  <TableHead>Output</TableHead>
                  <TableHead>Credits</TableHead>
                  <TableHead>Time</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {log.entries.map((entry) => {
                  const { label, tool } = usageLogLabel(entry);
                  return (
                    <TableRow key={entry.id}>
                      <TableCell className={tool ? "text-xs" : "font-mono text-xs"}>
                        {label}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {tool ? "—" : formatInteger(entry.input_tokens)}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {tool ? "—" : formatInteger(entry.output_tokens)}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {formatCreditsFromUsd(entry.cost_usd)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {formatDateTime(entry.created_at_ms, timeZone)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </section>
        </>
      ) : null}
    </div>
  );
}
