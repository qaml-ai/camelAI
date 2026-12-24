import { describe, expect, it, vi } from "vitest";
import type { ChatEnv } from "../src/chat-thread/types";
import { runtimeSystemPromptAppend } from "../src/agent-runtime/run-gates";
import {
  fitWorkspaceGuidance, PROMPT_BUDGET_MARGIN_CHARS, V1_SYSTEM_PROMPT_APPEND_MAX_CHARS, WORKSPACE_GUIDANCE_PROMPT_MAX_CHARS,
} from "../src/agent-runtime/workspace-guidance-prompt";
import { createPiSystemPrompt } from "../src/pi-system-prompt";

import { RUNTIME_PROMPT_PREAMBLE, RUNTIME_V2_PROMPT_PREAMBLE } from "../src/agent-runtime/runtime-prompt";
import { resolveAgentSkillCatalog } from "../src/selfhost-agent-pack";

const context = { orgId: "org", workspaceId: "workspace", threadId: "thread", userId: null, userEmail: null, userName: null };
const empty = { instructions: "", skills: [], revision: null };
const maximum = {
  revision: "1:0123456789abcdef",
  instructions: "first line\n" + "i".repeat(7989),
  skills: Array.from({ length: 50 }, (_, i) => ({
    name: `skill-${i.toString().padStart(2, "0")}`.padEnd(40, "n"),
    description: "Description".padEnd(200, "d"),
  })),
};

describe("workspace guidance prompt budgets", () => {
  it("uses registered camelAI names in hosted codemode examples and leaves member text alone", () => {
    const instructions = "A member example: tools.write()";
    const prompt = runtimeSystemPromptAppend({} as ChatEnv, context, { ...empty, instructions }, "v2");
    expect(prompt).toContain(instructions);
    const stock = prompt.split("<workspace_instructions>")[0];
    for (const tool of ["read_skill", "write", "list_integrations", "add_shadcn_component", "run_code",
      "list_commits", "add_dependency", "grep", "find"]) {
      expect(stock).toContain(`tools.camel__${tool}`);
      expect(stock).not.toContain(`tools.${tool}(`);
    }
    expect(stock).toContain('await tools.camel__read_skill({ skill: "developing-software" })');
    expect(stock).not.toContain('`read_skill(');
  });

  it("directs v2 agents to the available upload reader without advertising unavailable scratch tools", () => {
    const prompt = runtimeSystemPromptAppend({} as ChatEnv, context, empty, "v2");
    expect(prompt).not.toContain("tools.read and tools.write in codemode");
    expect(prompt).not.toContain("fs.readFile");
    expect(prompt).toContain('tools.camel__read({ location: "r2", path })');
  });

  it.each([undefined, "v2"] as const)("keeps the base prompt identical for empty guidance (%s)", version => {
    const env = { APP_AGENTS_AVAILABLE: "1" } as ChatEnv;
    const base = createPiSystemPrompt(context, resolveAgentSkillCatalog(env));
    const preamble = version === "v2" ? RUNTIME_V2_PROMPT_PREAMBLE : RUNTIME_PROMPT_PREAMBLE;
    expect(preamble).not.toContain("save_workspace_skill");
    expect(runtimeSystemPromptAppend(env, context, empty, version)).toBe(preamble + "\n\n" + base);
  });

  it.each([
    [24_000, "full"], [12_000, "no_descriptions"], [10_000, "truncated_catalog"],
    [2000, "truncated_instructions"], [300, "omitted"],
  ] as const)("fits the actual section framing into %i characters at %s", (budget, level) => {
    const fit = fitWorkspaceGuidance(maximum, budget);
    expect(fit.level).toBe(level);
    const base = createPiSystemPrompt(context, { skillNames: [] });
    const prompt = createPiSystemPrompt(context, { skillNames: [], workspaceSections: fit.sections });
    const delta = prompt.length - base.length;
    expect(delta).toBeLessThanOrEqual(budget);
    const names = maximum.skills.slice(0, maximum.skills.length - fit.omittedSkills);
    expect(prompt.match(/^- skill-\S+/gm)).toEqual(names.length ? names.map(skill => "- " + skill.name) : null);
    if (level === "full") expect(prompt).toContain(maximum.skills[49].description);
    if (level === "no_descriptions" || level === "truncated_catalog") {
      expect(prompt).toContain("descriptions are left out");
      expect(prompt).not.toContain(maximum.skills[0].description);
    }
    if (level === "truncated_catalog") {
      expect(names.length).toBeGreaterThan(0);
      expect(prompt).toContain(`- …and ${fit.omittedSkills} more. read_skill answers an unknown name with the full list of workspace skills.`);
      expect(delta + maximum.skills[names.length].name.length).toBeGreaterThan(budget);
    }
    if (level === "truncated_instructions") {
      expect(prompt).toContain("first line\n[The workspace instructions were cut short");
      expect(fit.sections.catalog).toBe("");
    }
    if (level === "omitted") expect(delta).toBe(0);
  });

  it("keeps the maximum instructions on v1 and reports one content-free trimming event", () => {
    const writeDataPoint = vi.fn();
    const env = { OBSERVABILITY_EVENTS: { writeDataPoint } } as unknown as ChatEnv;
    const base = runtimeSystemPromptAppend(env, context, empty);
    const budget = V1_SYSTEM_PROMPT_APPEND_MAX_CHARS - base.length - PROMPT_BUDGET_MARGIN_CHARS;
    const expected = fitWorkspaceGuidance(maximum, budget);
    const prompt = runtimeSystemPromptAppend(env, context, maximum);
    expect(prompt.length).toBeLessThanOrEqual(V1_SYSTEM_PROMPT_APPEND_MAX_CHARS - PROMPT_BUDGET_MARGIN_CHARS);
    expect(prompt).toContain(maximum.instructions);
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
    const event = writeDataPoint.mock.calls[0][0];
    expect(event.blobs.filter(Boolean)).toEqual([
      "workspace_guidance_prompt_trimmed", "info", "runtime_thread", "prompt", expected.level,
      context.threadId, context.workspaceId, context.orgId,
    ]);
    expect(event.doubles.slice(3)).toEqual([expected.omittedSkills, budget]);
  });

  it("renders the maximum v2 guidance and a typical v1 configuration in full", () => {
    const writeDataPoint = vi.fn();
    const env = { OBSERVABILITY_EVENTS: { writeDataPoint } } as unknown as ChatEnv;
    const typical = { ...maximum, instructions: "x".repeat(2000), skills: maximum.skills.slice(0, 10) };
    for (const [guidance, version] of [[maximum, "v2"], [typical, undefined]] as const) {
      const prompt = runtimeSystemPromptAppend(env, context, guidance, version);
      expect(prompt).toContain(guidance.instructions);
      for (const { name, description } of guidance.skills) expect(prompt).toContain(`- ${name} — ${description}`);
      if (version === "v2") expect(prompt.length - runtimeSystemPromptAppend(env, context, empty, version).length)
        .toBeLessThanOrEqual(WORKSPACE_GUIDANCE_PROMPT_MAX_CHARS);
    }
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("enforces the v2 cap when escaping repeated section tags expands valid inputs", () => {
    const writeDataPoint = vi.fn();
    const env = { OBSERVABILITY_EVENTS: { writeDataPoint } } as unknown as ChatEnv;
    const guidance = { ...maximum, instructions: "<skills>".repeat(1000),
      skills: maximum.skills.map(skill => ({ ...skill, description: "<skills>".repeat(25) })) };
    const prompt = runtimeSystemPromptAppend(env, context, guidance, "v2");
    expect(prompt.length - runtimeSystemPromptAppend(env, context, empty, "v2").length).toBeLessThanOrEqual(WORKSPACE_GUIDANCE_PROMPT_MAX_CHARS);
    expect(prompt).toContain("&lt;skills>".repeat(1000));
    expect(writeDataPoint.mock.calls.map(([event]) => event.blobs[4])).toEqual(["no_descriptions"]);
  });

  it("budgets escaped text against a self-host pack and leaves complete framing", () => {
    const env = { SELFHOST_AGENT_PROMPT_APPEND: "operator note ".repeat(730) } as ChatEnv;
    const guidance = { ...maximum, instructions: "<skills>".repeat(1000) };
    const prompt = runtimeSystemPromptAppend(env, context, guidance);
    expect(prompt.length).toBeLessThanOrEqual(V1_SYSTEM_PROMPT_APPEND_MAX_CHARS - PROMPT_BUDGET_MARGIN_CHARS);
    expect(prompt).toContain("&lt;skills>");
    expect(prompt).toContain("cut short to fit this deployment's prompt limit.]\n</workspace_instructions>");
  });
});
