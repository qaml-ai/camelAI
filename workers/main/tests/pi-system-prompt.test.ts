import { describe, expect, it } from "vitest";

import {
  APP_AGENTS_UNAVAILABLE_PROMPT,
  DEPLOYED_CONNECTIONS_BINDING_DISABLED_PROMPT,
  createPiSystemPrompt,
  createPiSubagentSystemPrompt,
} from "../src/pi-system-prompt";

const context = {
  threadId: "thread_1",
  workspaceId: "workspace_1",
  orgId: "org_1",
};

it("tells the agent to re-read project files edited in Code view", () => {
  expect(createPiSystemPrompt(context, { skillNames: [] })).toContain(
    "Users can also edit project files directly in camelCode's Code view, so re-read a file before you modify it instead of relying on an earlier read.");
});

describe("createPiSystemPrompt app agents", () => {
  it("sends every app agent to camelRun through the CAMELRUN binding by default", () => {
    const prompt = createPiSystemPrompt(context, { skillNames: ["developing-software"] });

    expect(prompt).toContain("runs on camelRun, camelAI's agent runtime, through the `CAMELRUN` binding");
    expect(prompt).toContain("Never hand-roll an agent loop");
    expect(prompt).toContain("`ai-chat` for an AI agent, chatbot, or assistant");
    expect(prompt).not.toContain(APP_AGENTS_UNAVAILABLE_PROMPT);
  });

  it("falls back to the AI binding where apps cannot reach camelRun", () => {
    const prompt = createPiSystemPrompt(context, {
      skillNames: ["developing-software"],
      appAgentsEnabled: false,
    });

    expect(prompt).toContain(APP_AGENTS_UNAVAILABLE_PROMPT);
    expect(prompt).not.toContain("Never hand-roll an agent loop");
  });
});

describe("createPiSystemPrompt deployed CONNECTIONS binding", () => {
  it("keeps js_exec CONNECTIONS guidance and omits the disable caveat by default", () => {
    const prompt = createPiSystemPrompt(context, {
      skillNames: ["developing-software"],
    });

    expect(prompt).toContain('await env.CONNECTIONS.find("provider-or-type")');
    expect(prompt).toContain("`integration-dashboard` for apps centered on workspace connections");
    expect(prompt).not.toContain(DEPLOYED_CONNECTIONS_BINDING_DISABLED_PROMPT);
    expect(prompt).toContain("Use top-level `delete_app`");
    expect(prompt).toContain("Use top-level `delete_project`");
    expect(prompt).toContain("always deletes every linked deployed app first");
  });

  it("adds a deployed-app CONNECTIONS disable caveat and softens the integration-dashboard template", () => {
    const prompt = createPiSystemPrompt(context, {
      skillNames: ["developing-software"],
      deployedConnectionsBindingEnabled: false,
    });

    expect(prompt).toContain(DEPLOYED_CONNECTIONS_BINDING_DISABLED_PROMPT);
    expect(prompt).toContain('await env.CONNECTIONS.find("provider-or-type")');
    expect(prompt).toContain(
      "`integration-dashboard` only when the UI is local/mock and never calls CONNECTIONS",
    );
    expect(prompt).not.toContain(
      "`integration-dashboard` for apps centered on workspace connections",
    );
  });

  it("propagates the caveat to subagent prompts", () => {
    const prompt = createPiSubagentSystemPrompt(context, "agent", {
      skillNames: ["developing-software"],
      deployedConnectionsBindingEnabled: false,
    });

    expect(prompt).toContain(DEPLOYED_CONNECTIONS_BINDING_DISABLED_PROMPT);
    expect(prompt).toContain("## Subagent Mode");
  });
});
