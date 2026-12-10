import { env, runInDurableObject } from "cloudflare:test";
import { testRuntime } from "@camelai/run/testing";
import { describe, expect, it } from "vitest";
import {
  WORKSPACE_GUIDANCE_MESSAGES as messages,
  WORKSPACE_SKILL_DESCRIPTION_MAX_CHARS,
  WORKSPACE_SKILLS_MAX_COUNT,
} from "../../../src/lib/workspace-skills";
import { CodeModeToolsBinding, type CodeModeToolsProps, toolValueFailureMessage } from "../src/code-mode-tools";
import { agentMcpHandler, agentMcpTools } from "../src/routes/agent-mcp";
import type { Env } from "../src/types";
import { createOrg, createWorkspace, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;
const tool = "save_workspace_skill";
const draft = {
  name: "weekly-report",
  description: "Use when someone asks for the Monday metrics report.",
  body: "1. Read the weekly metrics.\n2. Summarize changes.",
};

function binding(props: CodeModeToolsProps): CodeModeToolsBinding {
  return Object.assign(Object.create(CodeModeToolsBinding.prototype), { env, ctx: { props } });
}

async function setup() {
  const userId = crypto.randomUUID();
  const { org, defaultWorkspaceId: workspaceId } = await createOrg(testEnv, "Team", userId);
  const props = { orgId: org.id, workspaceId, userId };
  return { props, org: testEnv.ORG.get(testEnv.ORG.idFromName(org.id)), tools: binding(props) };
}

describe("save_workspace_skill", () => {
  it("is a direct MCP tool with three required strings and is absent from code discovery", async () => {
    expect(agentMcpTools().find(entry => entry.name === tool)).toMatchObject({
      _meta: { "agent-runtime/exposure": "direct" },
      inputSchema: {
        required: ["name", "description", "body"],
        properties: { name: { type: "string" }, description: { type: "string" }, body: { type: "string" } },
        additionalProperties: false,
      },
    });
    const tools = await binding({ orgId: "org", workspaceId: "workspace" }).listTools();
    expect(tools.map(entry => entry.name)).not.toContain(tool);
  });

  it("describes and saves a normalized draft, then replaces it in the same workspace", async () => {
    const { props, org, tools } = await setup();
    const other = await createWorkspace(testEnv, props.orgId, "Other workspace", props.userId);
    const raw = { name: ` ${draft.name} `, description: draft.description.replace("when ", "when\r\n"), body: draft.body.replace("\n", "\r\n") };
    expect(await tools.describeDestructiveConfirmation(tool, raw))
      .toMatchObject({ fingerprint: "create", question: `Save /weekly-report as a skill in this workspace? Everyone in the workspace can use it. ${draft.description}` });
    expect(await org.listWorkspaceSkills(props.workspaceId)).toEqual([]);
    const result = await binding({ ...props, preconfirmed: true, confirmedFingerprint: "create" }).callTool(tool, raw);
    const saved = await org.getWorkspaceSkillByName(props.workspaceId, draft.name);
    expect(saved).toMatchObject({ ...draft, createdBy: props.userId, updatedBy: props.userId });
    const success = {
      success: true, created: true, skill: { name: draft.name, description: draft.description },
      settings_path: `/settings/workspace/skills?skill=${saved!.id}`,
      message: "Saved /weekly-report. Anyone in this workspace can type /weekly-report in a chat to use it, or edit it in Settings → Workspace → Skills.",
    };
    expect(result).toEqual(success);
    const next = { ...draft, description: "Use when the team requests a summary.", body: "1. Compare this week with last week." };
    expect(await tools.describeDestructiveConfirmation(tool, next))
      .toMatchObject({ fingerprint: `replace:${saved!.id}:${saved!.updatedAt}`, question: `Replace the workspace skill /weekly-report with this draft? Its description and steps will be overwritten. ${next.description}` });
    expect(await org.getWorkspaceSkillByName(props.workspaceId, draft.name)).toEqual(saved);
    const editor = crypto.randomUUID();
    expect(await binding({ ...props, userId: editor, preconfirmed: true, confirmedFingerprint: `replace:${saved!.id}:${saved!.updatedAt}` }).callTool(tool, next))
      .toEqual({ ...success, created: false, skill: { name: next.name, description: next.description } });
    expect(await org.getWorkspaceSkillByName(props.workspaceId, draft.name))
      .toMatchObject({ ...next, id: saved!.id, createdBy: props.userId, updatedBy: editor });
    expect(await org.listWorkspaceSkills(other.id)).toEqual([]);
  });

  it("rejects invalid drafts before asking a question", async () => {
    const { tools } = await setup();
    for (const [changes, error] of [
      [{ name: "bad--name" }, messages.namePattern],
      [{ name: "developing-software" }, messages.nameBuiltIn("developing-software")],
      [{ description: "x".repeat(WORKSPACE_SKILL_DESCRIPTION_MAX_CHARS + 1) }, messages.descriptionTooLong],
    ] as const) {
      await expect(tools.describeDestructiveConfirmation(tool, { ...draft, ...changes }))
        .rejects.toThrow(`Cannot save this skill: ${error}`);
    }
  });

  it("checks the limit before asking to create, and allows a replacement at the limit", async () => {
    const { props, org, tools } = await setup();
    for (let i = 0; i < WORKSPACE_SKILLS_MAX_COUNT; i++) {
      expect((await org.createWorkspaceSkill(props.workspaceId, { ...draft, name: `report-${i}` }, props.userId)).ok).toBe(true);
    }
    await expect(tools.describeDestructiveConfirmation(tool, draft))
      .rejects.toThrow(`Cannot save this skill: ${messages.limitReached}`);
    expect(await tools.describeDestructiveConfirmation(tool, { ...draft, name: "report-0" }))
      .toMatchObject({ question: expect.stringContaining("Replace the workspace skill /report-0") });
  });

  it("requires both confirmation and an actor for a write", async () => {
    const { props, org, tools } = await setup();
    const reason = "Confirmation is only available when the tool is called directly, not from code.";
    const result = await tools.callTool(tool, draft);
    expect(result).toEqual({ success: false, cancelled: true, unavailable_reason: reason, message: reason });
    expect(toolValueFailureMessage(result)).toBeNull();
    await expect(binding({ ...props, userId: undefined, preconfirmed: true, confirmedFingerprint: "create" }).callTool(tool, draft))
      .rejects.toThrow("Saving a skill needs the user who asked for it.");
    expect(await org.listWorkspaceSkills(props.workspaceId)).toEqual([]);
  });

  async function confirmedCall() {
    const { props, org } = await setup();
    const thread = await org.createThread(props.workspaceId, "Chat", props.userId);
    const runtime = await testRuntime();
    const handler = agentMcpHandler({
      ...env, AGENT_RUNTIME_URL: runtime.url, AGENT_RUNTIME_TENANT: "chiridion",
    } as unknown as Env, binding, { fetch: runtime.fetch });
    const key = crypto.randomUUID();
    const call = async (extra = {}) => {
      const request = await runtime.request("https://camel.test/mcp/agent", {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: draft, _meta: { "agent-runtime/idempotencyKey": key }, ...extra },
      }, { tenant: "chiridion", subject: props.userId, context: { org: props.orgId, workspace: props.workspaceId, thread: thread.id } });
      const response = await handler(request);
      return (await response.json() as { result: { structuredContent?: unknown } }).result;
    };
    const remembered = () => runInDurableObject(org, (_instance, state) => state.storage.kv.get("tool-confirmation:" + key) ?? null);
    return { call, org, props, remembered, key };
  }

  it("leaves the workspace empty when the user declines through MCP", async () => {
    const { props, org, call, remembered } = await confirmedCall();
    expect(await call()).toMatchObject({ resultType: "input_required" });
    expect(await org.listWorkspaceSkills(props.workspaceId)).toEqual([]);
    const declined = await call({ inputResponses: { input_1: { action: "decline" } } });
    expect(declined.structuredContent).toEqual({ success: false, cancelled: true, message: "Skill not saved." });
    expect(toolValueFailureMessage(declined.structuredContent)).toBeNull();
    expect(await org.listWorkspaceSkills(props.workspaceId)).toEqual([]);
    expect(await remembered()).toBeNull();
  });

  const changed = { success: false, cancelled: true, changed: true, message: "The skill changed while you were confirming. Ask the user again." };
  const accept = { inputResponses: { input_1: { action: "accept", content: {} } } };

  it.each(["missing", "expired"])("refuses an accepted answer with a %s fingerprint", async state => {
    const { call, org, props, key, remembered } = await confirmedCall();
    if (state === "expired") {
      expect(await call()).toMatchObject({ resultType: "input_required" });
      expect(await org.getToolConfirmation(key)).toBe("create");
      await runInDurableObject(org, (_instance, state) => {
        state.storage.kv.put("tool-confirmation:" + key, { fingerprint: "create", expires: Date.now() - 1 });
      });
    }
    expect(await org.getToolConfirmation(key)).toBeNull();
    expect((await call(accept)).structuredContent).toEqual(changed);
    expect(await org.listWorkspaceSkills(props.workspaceId)).toEqual([]);
    expect(await remembered()).toBeNull();
  });

  it.each(["create", "replace"] as const)("refuses a changed %s on the resumed call and at the tool itself", async mode => {
    const { call, props, org, remembered } = await confirmedCall();
    const create = (body: string) => org.createWorkspaceSkill(props.workspaceId, { ...draft, body }, "colleague");
    if (mode === "replace") expect((await create("Original")).ok).toBe(true);
    const before = await org.getWorkspaceSkillByName(props.workspaceId, draft.name);
    const fingerprint = before ? `replace:${before.id}:${before.updatedAt}` : "create";
    expect(await call()).toMatchObject({ resultType: "input_required", inputRequests: { input_1: { params: {
      message: expect.stringContaining(before ? "Replace the workspace skill" : "Save /weekly-report"),
    } } } });
    expect(await remembered()).toMatchObject({ fingerprint });
    const colleague = before
      ? await org.updateWorkspaceSkill(props.workspaceId, before.id, { ...draft, body: "Colleague's edit" }, "colleague", before.updatedAt)
      : await create("Colleague's creation");
    if (!colleague.ok) throw new Error(colleague.message);
    expect((await call(accept)).structuredContent).toEqual(changed);
    expect(await remembered()).toBeNull();
    expect(await binding({ ...props, preconfirmed: true, confirmedFingerprint: fingerprint }).callTool(tool, draft)).toEqual(changed);
    expect(await org.getWorkspaceSkillByName(props.workspaceId, draft.name)).toEqual(colleague.value);
  });

  it("forgets accepted confirmations after both create and replace", async () => {
    const { call, remembered } = await confirmedCall();
    for (const created of [true, false]) {
      expect(await call()).toMatchObject({ resultType: "input_required" });
      expect((await call(accept)).structuredContent).toMatchObject({ success: true, created });
      expect(await remembered()).toBeNull();
    }
  });

  it("replaces expired confirmations and sweeps abandoned entries", async () => {
    const { org } = await setup();
    await runInDurableObject(org, (_instance, state) => {
      for (const key of ["abandoned", "expired"]) state.storage.kv.put("tool-confirmation:" + key, { fingerprint: "old", expires: Date.now() - 1 });
    });
    expect(await org.rememberToolConfirmation("expired", "current")).toBe("current");
    expect(await org.rememberToolConfirmation("expired", "later")).toBe("current");
    expect(await runInDurableObject(org, (_instance, state) => state.storage.kv.get("tool-confirmation:abandoned") ?? null)).toBeNull();
  });
});
