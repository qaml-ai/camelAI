import { describe, expect, it } from "vitest";
import { staleScopeResponse } from "@/lib/settings-scope";

describe("rendered settings scope", () => {
  it("accepts matching fields from native forms and JSON", () => {
    const form = new FormData();
    form.set("scopeOrgId", "org");
    form.set("scopeWorkspaceId", "ws");
    expect(staleScopeResponse(form, { orgId: "org", workspaceId: "ws" })).toBeNull();
    expect(staleScopeResponse({ scopeOrgId: "org" }, { orgId: "org" })).toBeNull();
  });
  it.each([{}, { scopeOrgId: "other", scopeWorkspaceId: "ws" }, { scopeOrgId: "org" },
    { scopeOrgId: "org", scopeWorkspaceId: "other" }])("returns 409 for stale or missing fields", body => {
    expect(staleScopeResponse(body, { orgId: "org", workspaceId: "ws" })).toMatchObject({
      init: { status: 409 }, data: { code: "stale_scope", error: "Not saved. This page is out of date. Reload it and try again." },
    });
  });
});
