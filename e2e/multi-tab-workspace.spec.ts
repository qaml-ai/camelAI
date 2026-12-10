import type { Page } from "@playwright/test";
import { expect, gotoHydrated, test } from "./base";

/**
 * Two tabs of one browser share the session cookie. A workspace switch in one
 * tab must not retarget what the other tab shows or writes.
 *
 * Needs real password sessions (LOCAL_AUTH_BYPASS ignores the session cookie,
 * so it cannot reproduce the bug) and an admin key to lift the free plan's
 * one-workspace limit, so it is skipped in the default local run. Run it
 * against a dev server started without LOCAL_AUTH_BYPASS:
 *   BASE_URL=http://localhost:3001 E2E_ADMIN_API_KEY=<ADMIN_API_KEY from .dev.vars> \
 *     bunx playwright test e2e/multi-tab-workspace.spec.ts
 */
const adminKey = process.env.E2E_ADMIN_API_KEY;

test.skip(
  process.env.E2E_LOCAL === "1" || !adminKey,
  "needs real sessions (no LOCAL_AUTH_BYPASS) and E2E_ADMIN_API_KEY",
);

interface AppAuthState {
  orgId: string;
  current: string | null;
  workspaces: Array<{ id: string; name: string }>;
}

async function appAuthState(page: Page): Promise<AppAuthState> {
  return page.evaluate(() => {
    const router = (window as unknown as {
      __reactRouterDataRouter: { state: { loaderData: Record<string, { authState?: unknown }> } };
    }).__reactRouterDataRouter;
    const authState = router.state.loaderData["routes/_app"]?.authState as {
      currentOrg: { id: string };
      currentWorkspace: { id: string } | null;
      allWorkspaces: Array<{ id: string; name: string }>;
    };
    return {
      orgId: authState.currentOrg.id,
      current: authState.currentWorkspace?.id ?? null,
      workspaces: authState.allWorkspaces.map(({ id, name }) => ({ id, name })),
    };
  });
}

async function signUp(page: Page): Promise<void> {
  await page.goto("/signup", { waitUntil: "networkidle" });
  const overlay = page.locator("[aria-hidden='true'].fixed.inset-0.z-\\[100\\]");
  if (await overlay.isVisible()) await page.reload({ waitUntil: "networkidle" });
  await expect(overlay).toHaveCount(0);
  await page.getByLabel("Email").fill(`multi-tab-${crypto.randomUUID()}@example.com`);
  await page.getByLabel("Password", { exact: true }).fill("password123");
  await page.getByLabel("Confirm password").fill("password123");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/onboarding(?:\?|$)/);

  let verificationUrl: string | null = null;
  await expect
    .poll(async () => {
      const response = await page.request.get("/api/dev/email-verification/latest");
      if (response.status() !== 200) return null;
      verificationUrl = ((await response.json()) as { verificationUrl?: string }).verificationUrl ?? null;
      return verificationUrl;
    }, { timeout: 15_000 })
    .toMatch(/\/api\/auth\/verify-email\?token=/);
  const link = new URL(verificationUrl!);
  await page.goto(`${link.pathname}${link.search}`);
  const completed = await page.evaluate(async () =>
    (await fetch("/api/onboarding/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    })).status,
  );
  expect(completed).toBe(200);
}

test("a workspace switch in one tab does not retarget another tab", async ({ page: tabA, context }) => {
  await signUp(tabA);
  await gotoHydrated(tabA, "/settings/organization/workspaces");
  const { orgId } = await appAuthState(tabA);
  const upgraded = await tabA.request.patch(`/api/admin/orgs/${orgId}`, {
    headers: { Authorization: `Bearer ${adminKey}` },
    data: { billing_status: "enterprise" },
  });
  expect(upgraded.status()).toBe(200);
  const created = await tabA.evaluate(async (scopeOrgId) => {
    const form = new FormData();
    form.set("intent", "createWorkspace");
    form.set("name", "Workspace Two");
    // Org-scoped settings forms post the org they were rendered for.
    form.set("scopeOrgId", scopeOrgId);
    return (await fetch("/settings/organization/workspaces.data", { method: "POST", body: form })).status;
  }, orgId);
  expect(created).toBe(200);

  await gotoHydrated(tabA, "/settings/workspace/general");
  const before = await appAuthState(tabA);
  const w1 = before.current!;
  const w2 = before.workspaces.find((workspace) => workspace.id !== w1)!.id;
  const w1Name = before.workspaces.find((workspace) => workspace.id === w1)!.name;

  // Tab B switches the browser's workspace, as the sidebar switcher does.
  const tabB = await context.newPage();
  await gotoHydrated(tabB, "/chat");
  const switched = await tabB.evaluate(async (workspaceId) =>
    (await fetch("/api/auth/switch-workspace", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    })).status,
  w2);
  expect(switched).toBe(200);
  await gotoHydrated(tabB, "/chat");
  expect((await appAuthState(tabB)).current).toBe(w2);

  // Tab A, still on workspace one, saves a rename: it must land on workspace one.
  await tabA.getByLabel("Workspace name").fill("Renamed in tab A");
  await tabA.getByRole("button", { name: "Save changes" }).click();
  await expect(tabA.getByLabel("Workspace name")).toHaveValue("Renamed in tab A");
  await expect.poll(async () => (await appAuthState(tabA)).current).toBe(w1);

  const check = await context.newPage();
  await gotoHydrated(check, "/settings/workspace/general");
  const names = Object.fromEntries((await appAuthState(check)).workspaces.map(({ id, name }) => [id, name]));
  expect(names[w1]).toBe("Renamed in tab A");
  expect(names[w2]).toBe("Workspace Two");
  expect(w1Name).not.toBe("Renamed in tab A");
});
