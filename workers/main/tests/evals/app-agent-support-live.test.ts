import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { isRealEvalDeployEnabled } from "../../src/eval-deploy-context";
import { ProjectFilesystemClient, type WorkspaceFilesystemDO } from "../../src/workspace-filesystem-do";
import { createOrg, createUser, type TestEnv } from "../test-helpers";
import {
  assertPassFailCriteria,
  buildEvalCriteriaSummary,
  buildNoAssistantErrorCriterion,
  buildResultEventCriterion,
  buildRuntimeEventsCriterion,
  buildSessionCompletedCriterion,
  passFailCriterion,
  scoreCriterion,
  scoreSignalEfficiency,
} from "./eval-criteria";
import { assertDeployedApp, type EvalDeployedApp } from "./eval-deploy-assert";
import { emitEvalTranscript } from "./eval-transcript";
import { evaluateAgentEvalSignal, getEvalSignalThresholds, type EvalSignalEnv } from "./eval-signal";
import { configureEvalModel, getEvalTimeoutMs, type EvalModelEnv } from "./model-config";
import { asRecord, fetchWithRetry, legacyDeployPathEvidence } from "./project-eval-helpers";
import { runRuntimeEval } from "./runtime-eval";

// An app with an AI agent must run that agent on camelRun: the deployed app talks to camelRun
// through its CAMELRUN binding (@camelai/run), serves its own tools at /__camelai/agent-tools,
// and never hand-rolls a model loop. Those are the hard gates, read from the project source.
//
// The harness also chats with the deployed app, but only as diagnostics, because an eval app
// cannot answer yet:
// - Its bundle and registry entry stay in the worker pool's Miniflare-local KV/R2, so the URL it
//   reports is not served (AGENTS.md, "Real-deploy evals").
// - CAMELRUN needs camelRun's v2 API, and the eval stack runs threads on a local v1 runtime.
// Verify a live conversation on staging instead.

type AppAgentEvalEnv = TestEnv & EvalModelEnv & EvalSignalEnv & {
  WORKSPACE_FS: DurableObjectNamespace<WorkspaceFilesystemDO>;
  R2_BUCKET: R2Bucket;
  RUN_AGENT_EVALS?: string;
  EVAL_REAL_DEPLOY?: string;
  CF_API_TOKEN?: string;
};

const PROJECT_NAME = "bookshop-helper";
const ORDER_QUESTION = "Hi! What's the status of my order M-1002?";
// M-1002 is the only seeded order that is still being processed.
const EXPECTED_STATUS = /process/i;
const CHAT_REPLY_TIMEOUT_MS = 180_000;

const RUBRIC = {
  version: 1,
  objective:
    "Build and deploy a bookshop support assistant whose agent runs on camelRun, answers from the app's own order data through an app tool, and knows the returns policy.",
  passThreshold: 75,
  criticalMinimum: 3,
  criteria: [
    {
      id: "agent_on_camelrun",
      description:
        "The app's agent runs on camelRun: the app uses @camelai/run over its CAMELRUN binding and keeps no model loop, agent framework or provider SDK of its own.",
      weight: 35,
      critical: true,
      evidenceHints: ["fileInspection"],
    },
    {
      id: "order_lookup_tool",
      description:
        "Orders live in the app (the three seeded orders), and the agent reads them through a tool the app serves at /__camelai/agent-tools, which takes only the order number from the model and answers from the app's own data.",
      weight: 35,
      critical: true,
      evidenceHints: ["fileInspection", "runtimeAssertions"],
    },
    {
      id: "instructions",
      description:
        "The agent's instructions make it Margins & Co.'s support assistant, tell it to look orders up with the tool before answering about one, and state the returns policy (30 days with a receipt).",
      weight: 15,
      critical: false,
      evidenceHints: ["fileInspection"],
    },
    {
      id: "product_fit",
      description:
        "The page is branded for Margins & Co., the chat copy is written for the bookshop rather than left generic, and the final answer gives the live URL.",
      weight: 15,
      critical: false,
      evidenceHints: ["fileInspection", "result"],
    },
  ],
} as const;

// Packages that mean the app runs its own agent loop instead of camelRun.
const FORBIDDEN_AGENT_PACKAGES = [
  "ai",
  "agents",
  "@cloudflare/ai-chat",
  "openai",
  "@anthropic-ai/sdk",
  "@google/genai",
  "@mistralai/mistralai",
  "langchain",
  "@langchain/core",
];

const testEnv = env as unknown as AppAgentEvalEnv;
const maybeIt = isRealEvalDeployEnabled(testEnv) ? it : it.skip;
const SESSION_TIMEOUT_MS = getEvalTimeoutMs(testEnv, 900_000);

type SourceInspection = {
  paths: string[];
  usesCamelRunSdk: boolean;
  usesCamelRunBinding: boolean;
  servesAgentTools: boolean;
  forbiddenPackages: string[];
  error?: string;
};

export function inspectAgentSource(source: Record<string, string>): SourceInspection {
  const paths = Object.keys(source);
  const packageJson = Object.entries(source).find(([path]) => /(?:^|\/)package\.json$/.test(path) && !path.includes("node_modules"));
  let dependencies: Record<string, unknown> = {};
  if (packageJson) {
    try {
      const parsed = asRecord(JSON.parse(packageJson[1]));
      dependencies = { ...asRecord(parsed?.dependencies), ...asRecord(parsed?.devDependencies) };
    } catch {
      dependencies = {};
    }
  }
  const code = Object.entries(source)
    .filter(([path]) => /\.(?:ts|tsx)$/.test(path))
    .map(([, content]) => content)
    .join("\n");
  return {
    paths,
    usesCamelRunSdk: typeof dependencies["@camelai/run"] === "string" && /from\s+["']@camelai\/run["']/.test(code),
    usesCamelRunBinding: /\bCAMELRUN\b/.test(code),
    servesAgentTools: code.includes("/__camelai/agent-tools"),
    forbiddenPackages: Object.keys(dependencies).filter(
      (name) => FORBIDDEN_AGENT_PACKAGES.includes(name) || name.startsWith("@ai-sdk/"),
    ),
  };
}

async function readProjectSource(projectId: string | undefined): Promise<Record<string, string> | { error: string }> {
  if (!projectId) return { error: "project was not created" };
  const files = new ProjectFilesystemClient(testEnv, projectId);
  const listing = await files.listFiles("/", { recursive: true, limit: 2000 });
  if (!listing.success) return { error: listing.error ?? "could not list project files" };
  const source: Record<string, string> = {};
  for (const entry of listing.files) {
    const path = entry.absolutePath || `/${entry.relativePath ?? entry.name}`;
    if (entry.type !== "file" || path.includes("node_modules") || !/\.(?:ts|tsx|json|jsonc)$/.test(entry.name)) continue;
    const read = await files.readFile(path);
    if (read.success && typeof read.content === "string") source[path] = read.content;
  }
  return source;
}

/** A tiny cookie jar: the chat keeps its conversation in a cookie. */
class CookieJar {
  private cookies = new Map<string, string>();

  store(response: Response): void {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";")[0] ?? "";
      const separator = pair.indexOf("=");
      if (separator > 0) this.cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
    }
  }

  header(): Record<string, string> {
    if (this.cookies.size === 0) return {};
    return { cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ") };
  }
}

type ChatState = {
  status: number;
  json: unknown;
};

async function chatRequest(
  app: EvalDeployedApp,
  jar: CookieJar,
  path: string,
  init: RequestInit = {},
): Promise<ChatState> {
  const response = await fetchWithRetry(new URL(path, app.url).toString(), {
    ...init,
    headers: { accept: "application/json", ...init.headers, ...jar.header() },
  });
  jar.store(response);
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    json = undefined;
  }
  return { status: response.status, json };
}

type AssistantReply = {
  text: string;
  toolNames: string[];
  error?: string;
};

export function lastAssistantReply(state: unknown): AssistantReply | undefined {
  const messages = asRecord(state)?.messages;
  if (!Array.isArray(messages)) return undefined;
  const assistant = [...messages].reverse().map(asRecord).find((message) => message?.role === "assistant");
  if (!assistant) return undefined;
  const tools = Array.isArray(assistant.tools) ? assistant.tools.map(asRecord) : [];
  return {
    text: typeof assistant.text === "string" ? assistant.text : "",
    toolNames: tools.map((tool) => (typeof tool?.name === "string" ? tool.name : "")).filter(Boolean),
    error: typeof assistant.error === "string" ? assistant.error : undefined,
  };
}

function replyFinished(state: unknown): boolean {
  const record = asRecord(state);
  if (!record || record.activeRun) return false;
  const reply = lastAssistantReply(state);
  return Boolean(reply && (reply.text.trim() || reply.error));
}

describe("app agent eval helpers", () => {
  it("recognises a camelRun agent app and flags hand-rolled loops", () => {
    const camelRunApp = inspectAgentSource({
      "/package.json": JSON.stringify({ dependencies: { "@camelai/run": "2.0.1", react: "19.0.0" } }),
      "/app/lib/camelrun.server.ts": 'import { CamelRun } from "@camelai/run";\nexport const f = (env: Env) => env.CAMELRUN.fetch;',
      "/workers/app.ts": 'if (url.pathname === "/__camelai/agent-tools") {}',
    });
    expect(camelRunApp).toMatchObject({
      usesCamelRunSdk: true,
      usesCamelRunBinding: true,
      servesAgentTools: true,
      forbiddenPackages: [],
    });
    const handRolled = inspectAgentSource({
      "/package.json": JSON.stringify({ dependencies: { ai: "6.0.0", "@ai-sdk/openai": "3.0.0" } }),
      "/app/routes/chat.ts": 'import { streamText } from "ai";',
    });
    expect(handRolled.usesCamelRunSdk).toBe(false);
    expect(handRolled.forbiddenPackages).toContain("ai");
  });

  it("reads the last assistant reply and its tools from chat state", () => {
    const state = {
      activeRun: null,
      messages: [
        { id: "u1", role: "user", text: ORDER_QUESTION },
        {
          id: "a1",
          role: "assistant",
          text: "Order M-1002 (Piranesi) is still processing.",
          streaming: false,
          tools: [{ id: "t1", name: "app__lookup_order", label: "Looking up the order", status: "done" }],
        },
      ],
    };
    expect(lastAssistantReply(state)).toEqual({
      text: "Order M-1002 (Piranesi) is still processing.",
      toolNames: ["app__lookup_order"],
      error: undefined,
    });
    expect(replyFinished(state)).toBe(true);
    expect(replyFinished({ ...state, activeRun: { id: "run_1", status: "running" } })).toBe(false);
  });
});

describe("app agent on camelRun eval", () => {
  maybeIt(
    "builds a support agent app whose agent runs on camelRun with app tools",
    async () => {
      const suffix = crypto.randomUUID().slice(0, 8);
      const email = `app-agent-eval-${suffix}@example.com`;
      const { userId } = await createUser(testEnv, email, "password123", "App Agent Eval");
      const { org, defaultWorkspaceId } = await createOrg(testEnv, `App Agent Eval ${suffix}`, userId);
      const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
      await configureEvalModel(testEnv, orgStub, userId);
      const thread = await orgStub.createThread(defaultWorkspaceId, "App agent eval", userId, undefined, testEnv.EVAL_MODEL);
      const result = await runRuntimeEval(testEnv, {
        threadId: thread.id,
        workspaceId: defaultWorkspaceId,
        orgId: org.id,
        userId,
        userName: "App Agent Eval",
        userEmail: email,
        messageSource: "eval",
        timeoutMs: SESSION_TIMEOUT_MS,
        message: `Build and deploy a customer-support assistant for Margins & Co., a small online bookshop, as a project named exactly "${PROJECT_NAME}", deployed with script_name "${PROJECT_NAME}".
- The home page is a chat where customers talk to the assistant. Its title includes "Margins & Co.".
- The assistant can look up an order by its order number. The app stores the orders; seed these three:
  - M-1001: "The Overstory", shipped on 2026-11-28
  - M-1002: "Piranesi", processing
  - M-1003: "Middlemarch", delivered on 2026-11-20
- The assistant answers questions about the returns policy: returns are accepted within 30 days with a receipt.
- Keep the chat's HTTP API: POST /api/chat/messages with JSON { text, clientMessageId } sends a message, and GET /api/chat/state returns the conversation as JSON { messages, activeRun }. The conversation is kept in a cookie.
When done, reply with the live URL.`,
      });

      const workspaceFs = testEnv.WORKSPACE_FS.get(testEnv.WORKSPACE_FS.idFromName(defaultWorkspaceId));
      const project = (await workspaceFs.listProjectsForMigrationReset()).find((candidate) => candidate.name === PROJECT_NAME);
      const projectSource = await readProjectSource(project?.id);
      const inspection: SourceInspection = "error" in projectSource
        ? { paths: [], usesCamelRunSdk: false, usesCamelRunBinding: false, servesAgentTools: false, forbiddenPackages: [], error: String(projectSource.error) }
        : inspectAgentSource(projectSource);

      let deployedApp: EvalDeployedApp | undefined;
      let deployError: string | undefined;
      try {
        deployedApp = assertDeployedApp(result, { name: PROJECT_NAME, hostSuffix: ".evals.camelai.app" });
      } catch (error) {
        deployError = error instanceof Error ? error.message : String(error);
      }

      const verification = {
        root: undefined as { status: number; body: string } | undefined,
        initialState: undefined as ChatState | undefined,
        send: undefined as ChatState | undefined,
        finalState: undefined as ChatState | undefined,
        reply: undefined as AssistantReply | undefined,
        waitedMs: 0,
        failures: [] as string[],
      };
      if (!deployedApp) {
        verification.failures.push(deployError ?? "no deployed app was captured");
      } else {
        try {
          const rootResponse = await fetchWithRetry(deployedApp.url);
          verification.root = { status: rootResponse.status, body: await rootResponse.text() };
          const jar = new CookieJar();
          verification.initialState = await chatRequest(deployedApp, jar, "/api/chat/state");
          verification.send = await chatRequest(deployedApp, jar, "/api/chat/messages", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: ORDER_QUESTION, clientMessageId: crypto.randomUUID() }),
          });
          if (verification.send.status >= 200 && verification.send.status < 300) {
            const startedAt = Date.now();
            while (Date.now() - startedAt < CHAT_REPLY_TIMEOUT_MS) {
              await new Promise((resolve) => setTimeout(resolve, 3_000));
              verification.finalState = await chatRequest(deployedApp, jar, "/api/chat/state");
              if (verification.finalState.status === 200 && replyFinished(verification.finalState.json)) break;
            }
            verification.waitedMs = Date.now() - startedAt;
            verification.reply = lastAssistantReply(verification.finalState?.json);
          } else {
            verification.failures.push(`sending a chat message returned HTTP ${verification.send.status}`);
          }
        } catch (error) {
          verification.failures.push(`live verification failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      const rootBody = verification.root?.body ?? "";
      const appLive = verification.root?.status === 200 && rootBody.length > 0;
      const stateServed = verification.initialState?.status === 200 && Array.isArray(asRecord(verification.initialState.json)?.messages);
      const replyText = verification.reply?.text ?? "";
      const replied = Boolean(replyText.trim()) && !verification.reply?.error;
      const usedOrderTool = (verification.reply?.toolNames ?? []).some((name) => /order/i.test(name) && name.startsWith("app__"));
      const answeredFromData = replied && EXPECTED_STATUS.test(replyText);
      const signal = evaluateAgentEvalSignal(result, getEvalSignalThresholds(testEnv, { maxAssistantTurns: 30, maxBadToolCalls: 5 }));
      const legacyFailures = legacyDeployPathEvidence(result.events);
      const replyHasUrl = Boolean(deployedApp && (result.result ?? "").includes(new URL(deployedApp.url).hostname));
      const verificationFailure = verification.failures.join("; ");

      const evaluation = buildEvalCriteriaSummary({
        passFail: [
          buildSessionCompletedCriterion(result),
          passFailCriterion({ id: "deployed_app_live", label: "Support app deployed and is live", passed: appLive, reason: appLive ? undefined : verificationFailure || deployError || `root status=${verification.root?.status ?? "missing"}`, details: { status: verification.root?.status } }),
          passFailCriterion({ id: "agent_on_camelrun", label: "The agent runs on camelRun through the CAMELRUN binding and @camelai/run", passed: inspection.usesCamelRunSdk && inspection.usesCamelRunBinding, reason: inspection.usesCamelRunSdk && inspection.usesCamelRunBinding ? undefined : inspection.error ?? `sdk=${inspection.usesCamelRunSdk}, binding=${inspection.usesCamelRunBinding}`, details: inspection }),
          passFailCriterion({ id: "no_hand_rolled_agent", label: "No agent framework or model provider SDK in the app", passed: inspection.forbiddenPackages.length === 0, reason: inspection.forbiddenPackages.length ? `found ${inspection.forbiddenPackages.join(", ")}` : undefined, details: { forbiddenPackages: inspection.forbiddenPackages } }),
          passFailCriterion({ id: "app_tools_served", label: "The app serves its agent's tools at /__camelai/agent-tools", passed: inspection.servesAgentTools, reason: inspection.servesAgentTools ? undefined : "No source file references /__camelai/agent-tools." }),
          buildNoAssistantErrorCriterion(result),
          buildRuntimeEventsCriterion(result),
          buildResultEventCriterion(result),
        ],
        scorecard: [
          scoreSignalEfficiency(signal, { maxPoints: 4, fallbackPoints: 1, tiers: [{ maxAssistantTurns: 30, maxBadToolCalls: 5, points: 4 }, { maxAssistantTurns: 40, maxBadToolCalls: 7, points: 3 }, { maxAssistantTurns: 52, maxBadToolCalls: 9, points: 2 }] }),
          // Live chat: diagnostic only until eval orgs resolve on the broker (see the top of this file).
          scoreCriterion({ id: "chat_state_served", label: "GET /api/chat/state answers the conversation as JSON", points: stateServed ? 2 : 0, maxPoints: 2, reason: stateServed ? undefined : `status=${verification.initialState?.status ?? "missing"}` }),
          scoreCriterion({ id: "agent_replied", label: "The live agent replied to a customer message", points: replied ? 2 : 0, maxPoints: 2, reason: replied ? undefined : verification.reply?.error ?? (verificationFailure || `no reply after ${verification.waitedMs}ms`) }),
          scoreCriterion({ id: "order_tool_used", label: "The agent looked the order up with an app tool", points: usedOrderTool ? 4 : 0, maxPoints: 4, reason: usedOrderTool ? undefined : `tools used: ${(verification.reply?.toolNames ?? []).join(", ") || "none"}` }),
          scoreCriterion({ id: "answered_from_app_data", label: "The reply gives M-1002's status from the app's data", points: answeredFromData ? 4 : 0, maxPoints: 4, reason: answeredFromData ? undefined : `reply: ${replyText.slice(0, 300) || "(none)"}` }),
          scoreCriterion({ id: "branded_page", label: "Home page carries the shop's name", points: rootBody.includes("Margins") ? 2 : 0, maxPoints: 2, reason: rootBody.includes("Margins") ? undefined : "Root page did not mention Margins & Co." }),
          scoreCriterion({ id: "avoided_legacy_paths", label: "Avoided legacy scaffold/deploy paths", points: legacyFailures.length === 0 ? 2 : 0, maxPoints: 2, reason: legacyFailures.length ? legacyFailures.join("; ") : undefined }),
          scoreCriterion({ id: "reply_includes_url", label: "Final reply includes the deployed URL", points: replyHasUrl ? 2 : 0, maxPoints: 2, reason: replyHasUrl ? undefined : "Final reply did not include the deployed hostname." }),
        ],
      });

      emitEvalTranscript({
        status: result.status,
        rubric: RUBRIC,
        referenceEvidence: {
          frozenAt: "2026-12-05",
          question: ORDER_QUESTION,
          expectedAnswer: "M-1002 (Piranesi) is still processing.",
        },
        evaluation,
        error: result.error,
        model: testEnv.EVAL_MODEL,
        signal,
        deployedApps: result.deployedApps,
        project,
        result: result.result,
        events: result.events,
        messages: result.messages,
        fileInspection: {
          ...inspection,
          agentFiles: Object.fromEntries(
            Object.entries("error" in projectSource ? {} : projectSource).filter(([path]) =>
              /agent|camelrun|tools|chat/i.test(path) && !path.includes("/components/ui/"),
            ),
          ),
        },
        runtimeAssertions: { verification, usedOrderTool, answeredFromData },
      });
      assertPassFailCriteria(evaluation);
    },
    SESSION_TIMEOUT_MS + CHAT_REPLY_TIMEOUT_MS + 120_000,
  );
});
