import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createOrg, createUser, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;
const email = () => `guidance-migration-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;

describe("OrgDO schema v59 (workspace instructions and skills)", () => {
  it("migrates an OrgDO at v58 to v59 and keeps the earlier versions' columns", async () => {
    const { userId } = await createUser(testEnv, email(), "password", "Migration User");
    const { org, defaultWorkspaceId } = await createOrg(testEnv, "Migration Org", userId);
    const workspaceId = defaultWorkspaceId as string;
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));

    // Put the object back to what a v58 OrgDO has: no guidance tables or revision column.
    await runInDurableObject(orgStub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP INDEX IF EXISTS idx_workspace_skills_workspace");
      sql.exec("DROP TABLE workspace_skills");
      sql.exec("DROP TABLE workspace_instructions");
      sql.exec("ALTER TABLE workspaces DROP COLUMN guidance_revision");
      state.storage.kv.put("schemaVersion", 58);
    });
    await evictDurableObject(orgStub);

    // The first call after the restart runs the v59 migration.
    expect(await orgStub.listWorkspaceSkills(workspaceId)).toEqual([]);
    const created = await orgStub.createWorkspaceSkill(
      workspaceId,
      { name: "weekly-report", description: "Use when someone asks for the Monday metrics report.", body: "1. Pull revenue." },
      userId,
    );
    expect(created.ok).toBe(true);

    await runInDurableObject(orgStub, (_instance, state) => {
      const sql = state.storage.sql;
      const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((row) => row.name);
      expect(tables).toEqual(expect.arrayContaining(["workspace_instructions", "workspace_skills"]));
      const workspaceColumns = sql.exec<{ name: string }>("PRAGMA table_info(workspaces)").toArray().map((row) => row.name);
      expect(workspaceColumns).toContain("guidance_revision");
      // v57 (goal mode) and v58 (public access) are untouched by the v59 block.
      const threadRuntimeColumns = sql.exec<{ name: string }>("PRAGMA table_info(thread_runtime)").toArray().map((row) => row.name);
      expect(threadRuntimeColumns).toContain("goal_id");
      const workerScriptColumns = sql.exec<{ name: string }>("PRAGMA table_info(worker_scripts)").toArray().map((row) => row.name);
      expect(workerScriptColumns).toContain("app_instance_id");
      expect(sql.exec("SELECT 1 FROM workspaces WHERE id = ?", workspaceId).toArray()).toHaveLength(1);
      // The goal cancellation confirmation migration advances OrgDO to v60.
      expect(state.storage.kv.get("schemaVersion")).toBe(60);
    });

    // Re-entering at v59 runs nothing again and keeps the data.
    await evictDurableObject(orgStub);
    expect((await orgStub.listWorkspaceSkills(workspaceId)).map((skill) => skill.name)).toEqual(["weekly-report"]);
  });
});
