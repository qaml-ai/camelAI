/**
 * Scheduled prompts on the direct runtime path (agent-runtime/scheduled-turns.ts)
 * and the run bookkeeping WorkspaceCronDO keeps for them.
 *
 * Run with: bun run test:workers
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";

const { startRuntimeTurnMock, directEnabledMock, directRowMock, moveOnSendMock, runtimeApiMock, v2JsonMock, pinNewThreadMock } = vi.hoisted(() => ({
  startRuntimeTurnMock: vi.fn(),
  directEnabledMock: vi.fn(() => true),
  directRowMock: vi.fn(),
  moveOnSendMock: vi.fn(),
  runtimeApiMock: vi.fn(),
  v2JsonMock: vi.fn(),
  pinNewThreadMock: vi.fn(async () => null),
}));

vi.mock("../src/agent-runtime/thread-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startRuntimeTurn: startRuntimeTurnMock,
  runtimeDirectThreadsEnabled: directEnabledMock,
  pinNewThreadToRuntime: pinNewThreadMock,
}));
vi.mock("../src/agent-runtime/thread-migration.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  directRuntimeRow: directRowMock,
  moveThreadForSend: moveOnSendMock,
}));
vi.mock("../src/agent-runtime/runtime-api.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runtimeApi: runtimeApiMock,
}));
vi.mock("../src/agent-runtime/runtime-v2.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  v2Json: v2JsonMock,
}));

import { RUNTIME_AUTOMATION_OUTCOME_INSTRUCTION, startScheduledRuntimeTurn } from "../src/agent-runtime/scheduled-turns";
import { RuntimeApiError } from "../src/agent-runtime/runtime-api";
import { CAMEL_CODE_LLM_MODEL } from "../../../src/lib/llm-provider-config";
import type { ChatEnv } from "../src/chat-thread/types";
import type { WorkspaceCronDO } from "../src/workspace-cron";
import { createOrg, createUser, listUserWorkspaces, type TestEnv } from "./test-helpers";

const ROW = { threadId: "t1", agentId: "agt_1", model: "m", keyScope: "hosted", configured: null, createdAt: 1, updatedAt: 1 };
const request = { orgId: "org1", workspaceId: "ws1", threadId: "t1", userId: "creator-1", runId: "run-1", trigger: "schedule" as const, message: "Summarize the week." };

beforeEach(() => {
  vi.clearAllMocks();
  directEnabledMock.mockReturnValue(true);
  directRowMock.mockResolvedValue(ROW);
  moveOnSendMock.mockResolvedValue({ row: null, outcome: { state: "retrying", retryAt: null, error: "HTTP 503" } });
  runtimeApiMock.mockResolvedValue({ requests: [] });
  startRuntimeTurnMock.mockResolvedValue({ status: "accepted", requestId: "run-1", agentId: "agt_1", fallback: null });
});

describe("startScheduledRuntimeTurn", () => {
  it("starts nothing where the runtime is not configured, or when the thread cannot move there", async () => {
    directEnabledMock.mockReturnValue(false);
    expect(await startScheduledRuntimeTurn({} as ChatEnv, request)).toBeNull();
    directEnabledMock.mockReturnValue(true);
    directRowMock.mockResolvedValue(null);
    expect(await startScheduledRuntimeTurn({} as ChatEnv, request)).toBeNull();
    expect(moveOnSendMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ threadId: "t1", userId: "creator-1" }));
    expect(startRuntimeTurnMock).not.toHaveBeenCalled();
  });

  it("retries pre-submit failures with the same occurrence id, up to three attempts", async () => {
    const unknown = new RuntimeApiError("Response lost", 503, "unavailable");
    const failed = new RuntimeApiError("Goal check failed", 503, "goal_check_unavailable");
    vi.useFakeTimers();
    try {
      startRuntimeTurnMock.mockRejectedValueOnce(failed)
        .mockRejectedValueOnce(new RuntimeApiError("Guidance changed", 503, "workspace_guidance_changed"));
      const send = startScheduledRuntimeTurn({} as ChatEnv, request);
      const accepted = expect(send).resolves.toEqual({ status: "accepted" });
      await Promise.all([accepted, vi.runAllTimersAsync()]);
      expect(startRuntimeTurnMock.mock.calls.map(([, turn]) => turn.clientMessageId)).toEqual(Array(3).fill(request.runId));
      startRuntimeTurnMock.mockClear().mockRejectedValue(failed);
      const exhausted = expect(startScheduledRuntimeTurn({} as ChatEnv, request)).rejects.toBe(failed);
      await Promise.all([exhausted, vi.runAllTimersAsync()]);
      expect(startRuntimeTurnMock).toHaveBeenCalledTimes(3);
      startRuntimeTurnMock.mockClear().mockRejectedValueOnce(unknown);
      await expect(startScheduledRuntimeTurn({} as ChatEnv, request)).rejects.toBe(unknown);
      expect(startRuntimeTurnMock).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves a thread still on ChatThreadDO first, then starts the run there", async () => {
    directRowMock.mockResolvedValue(null);
    moveOnSendMock.mockResolvedValue({ row: ROW });
    expect(await startScheduledRuntimeTurn({} as ChatEnv, request)).toEqual({ status: "accepted" });
    expect(startRuntimeTurnMock.mock.calls[0][1]).toMatchObject({ row: ROW });
  });

  it("skips the retry when the thread gained a busy agent during backoff", async () => {
    directRowMock.mockResolvedValueOnce({ ...ROW, agentId: null })
      .mockResolvedValue({ ...ROW, runtimeVersion: "v2" });
    v2JsonMock.mockResolvedValue({ activeRunId: "other-run" });
    startRuntimeTurnMock.mockRejectedValueOnce(new RuntimeApiError("Goal check failed", 503, "goal_check_unavailable"));
    vi.useFakeTimers();
    try {
      const send = startScheduledRuntimeTurn({} as ChatEnv, request);
      await vi.runAllTimersAsync();
      expect(await send).toMatchObject({ status: "busy" });
      expect(startRuntimeTurnMock).toHaveBeenCalledOnce();
      expect(v2JsonMock).toHaveBeenCalledWith(expect.anything(), `/agents/${ROW.agentId}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says a thread that can never move is unmovable, so the scheduler gives the prompt a new one", async () => {
    directRowMock.mockResolvedValue(null);
    moveOnSendMock.mockResolvedValue({ row: null, outcome: { state: "readonly", reason: "too_large" } });
    expect(await startScheduledRuntimeTurn({} as ChatEnv, request)).toEqual({ status: "unmovable", reason: "too_large" });
    expect(startRuntimeTurnMock).not.toHaveBeenCalled();
  });

  it("starts the run as its creator, with the outcome instruction and the run's id", async () => {
    expect(await startScheduledRuntimeTurn({} as ChatEnv, request)).toEqual({ status: "accepted" });
    expect(directRowMock).toHaveBeenCalledWith(expect.anything(), "org1", "t1", { adopt: true });
    const input = startRuntimeTurnMock.mock.calls[0][1];
    expect(input).toMatchObject({
      row: ROW,
      sender: { userId: "creator-1", userName: "Scheduler" },
      clientMessageId: "run-1",
      source: "scheduled prompt",
      skipCamelCodeAllowance: true,
    });
    expect(input.text).toContain(RUNTIME_AUTOMATION_OUTCOME_INSTRUCTION);
    // The outcome tool as the runtime names it, never the in-DO name.
    expect(input.text).toContain("tools.camel__report_automation_outcome(");
    expect(input.text).not.toMatch(/`report_automation_outcome`/);
    expect(input.text).toContain("Summarize the week.");
  });

  it("is busy while the agent is in a turn, rather than steer into it", async () => {
    runtimeApiMock.mockResolvedValue({ requests: [{ state: "running", method: "prompt" }] });
    expect(await startScheduledRuntimeTurn({} as ChatEnv, request)).toEqual({ status: "busy", error: "Thread is busy with another run" });
    expect(startRuntimeTurnMock).not.toHaveBeenCalled();
  });

  it("counts manual run-now turns with the run id as the retry key", async () => {
    expect(await startScheduledRuntimeTurn({} as ChatEnv, { ...request, trigger: "manual" })).toEqual({ status: "accepted" });
    expect(startRuntimeTurnMock.mock.calls[0][1]).toMatchObject({ clientMessageId: "run-1", skipCamelCodeAllowance: false });
  });

  it.each(["queued", "running", "input_required"])("leaves the schedule alone while the v2 agent is %s", async (status) => {
    directRowMock.mockResolvedValue({ ...ROW, runtimeVersion: "v2" });
    v2JsonMock.mockResolvedValue({ activeRunId: null, lastRun: { status } });
    expect(await startScheduledRuntimeTurn({} as ChatEnv, request)).toEqual({ status: "busy", error: "Thread is busy with another run" });
    expect(v2JsonMock).toHaveBeenCalledWith(expect.anything(), `/agents/${ROW.agentId}`);
    expect(runtimeApiMock).not.toHaveBeenCalled();
    expect(startRuntimeTurnMock).not.toHaveBeenCalled();
  });

  it("submits the idle v2 agent's scheduled prompt with its original run id", async () => {
    const row = { ...ROW, runtimeVersion: "v2" };
    directRowMock.mockResolvedValue(row);
    v2JsonMock.mockResolvedValueOnce({ activeRunId: null, lastRun: { status: "completed" } })
      .mockResolvedValueOnce({ runs: [] });
    expect(await startScheduledRuntimeTurn({} as ChatEnv, request)).toEqual({ status: "accepted" });
    expect(startRuntimeTurnMock.mock.calls[0][1]).toMatchObject({ row, clientMessageId: request.runId });
    expect(runtimeApiMock).not.toHaveBeenCalled();
  });

  it("recognizes a paused v2 run when a newer queue entry was cancelled", async () => {
    directRowMock.mockResolvedValue({ ...ROW, runtimeVersion: "v2" });
    v2JsonMock.mockResolvedValueOnce({ activeRunId: null, lastRun: { status: "cancelled" } })
      .mockResolvedValueOnce({ runs: [{ status: "input_required" }] });
    expect(await startScheduledRuntimeTurn({} as ChatEnv, request)).toEqual({ status: "busy", error: "Thread is busy with another run" });
    expect(v2JsonMock).toHaveBeenLastCalledWith(expect.anything(), `/agents/${ROW.agentId}/inputs`);
    expect(startRuntimeTurnMock).not.toHaveBeenCalled();
  });
});

/** A DO call's rejection, awaited in place (a `.rejects` on a stub call leaves the remote error unhandled). */
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String(error);
  }
  return "resolved";
}

describe("WorkspaceCronDO scheduled run outcomes for direct threads", () => {
  const testEnv = env as unknown as TestEnv & { WORKSPACE_CRON: DurableObjectNamespace<WorkspaceCronDO> };

  async function startedRun() {
    const { userId } = await createUser(testEnv, `cron-rt-${crypto.randomUUID()}@example.com`, "password123", "Cron Owner");
    const { org } = await createOrg(testEnv, "Cron Org", userId);
    const workspaceId = (await listUserWorkspaces(testEnv, userId, org.id))[0]!.id;
    const cron = testEnv.WORKSPACE_CRON.get(testEnv.WORKSPACE_CRON.idFromName(workspaceId)) as DurableObjectStub<WorkspaceCronDO>;
    const prompt = await cron.createScheduledPrompt({
      workspaceId, name: "Digest", prompt: "Summarize.", cronExpression: "0 9 * * *", createdBy: userId, scheduledByThreadId: "origin",
    });
    const run = await cron.runScheduledPromptNow(workspaceId, prompt.id);
    const runs = await cron.listAutomationRuns(workspaceId, { limitPerAutomation: 5 });
    const runId = runs[`scheduled_prompt:${prompt.id}`]![0]!.id;
    return { cron, workspaceId, promptId: prompt.id, runId, threadId: run!.dispatch.thread_id };
  }

  async function latestRun(cron: DurableObjectStub<WorkspaceCronDO>, workspaceId: string, promptId: string) {
    const runs = await cron.listAutomationRuns(workspaceId, { limitPerAutomation: 5 });
    return runs[`scheduled_prompt:${promptId}`]![0]!;
  }

  it("passes the unprefixed stored prompt from the cron dispatcher", async () => {
    const { cron, workspaceId, promptId } = await startedRun();
    const input = startRuntimeTurnMock.mock.calls.at(-1)![1];
    expect(input.invocationText).toBe("Summarize.");
    expect(input.text).toContain("Scheduled prompt");
    expect((await latestRun(cron, workspaceId, promptId)).id).toBe(input.clientMessageId);
  });

  it.each([CAMEL_CODE_LLM_MODEL, "gpt-6-luna"] as const)(
    "checks native eligibility for a new %s scheduled chat and preserves an existing schedule's thread",
    async (model) => {
      const { userId } = await createUser(testEnv, `cron-placement-${crypto.randomUUID()}@example.com`, "password123", "Cron Owner");
      const { org } = await createOrg(testEnv, "Cron Org", userId);
      const workspaceId = (await listUserWorkspaces(testEnv, userId, org.id))[0]!.id;
      const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
      await orgStub.setModelPickerConfig({
        use_platform_defaults: false,
        default_model: model,
        models: [{ id: model, added_at: Date.now() }],
      });
      const cron = testEnv.WORKSPACE_CRON.get(testEnv.WORKSPACE_CRON.idFromName(workspaceId));
      const prompt = await cron.createScheduledPrompt({
        workspaceId, name: "Digest", prompt: "Summarize.", cronExpression: "0 9 * * *", createdBy: userId, enabled: false,
      });
      expect(pinNewThreadMock).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ threadId: prompt.thread_id, workspaceId }),
      );

      await cron.runScheduledPromptNow(workspaceId, prompt.id);
      expect(pinNewThreadMock).toHaveBeenCalledTimes(1);
      expect((await latestRun(cron, workspaceId, prompt.id)).thread_id).toBe(prompt.thread_id);
    },
  );

  it("runs a system prompt on the runtime as the org's owner", async () => {
    const { userId } = await createUser(testEnv, `cron-sys-${crypto.randomUUID()}@example.com`, "password123", "Cron Owner");
    const { org } = await createOrg(testEnv, "Cron Org", userId);
    const workspaceId = (await listUserWorkspaces(testEnv, userId, org.id))[0]!.id;
    const cron = testEnv.WORKSPACE_CRON.get(testEnv.WORKSPACE_CRON.idFromName(workspaceId)) as DurableObjectStub<WorkspaceCronDO>;
    const prompt = await cron.createScheduledPrompt({
      workspaceId, name: "Digest", prompt: "Summarize.", cronExpression: "0 9 * * *", createdBy: "system", scheduledByThreadId: "origin",
    });
    await cron.runScheduledPromptNow(workspaceId, prompt.id);
    expect(startRuntimeTurnMock).toHaveBeenCalledTimes(1);
    expect(startRuntimeTurnMock.mock.calls[0][1]).toMatchObject({ sender: { userId, userName: "Scheduler" }, skipCamelCodeAllowance: false });
  });

  it("gives a prompt whose thread can never move a new thread, and runs it there with a note", async () => {
    const { userId } = await createUser(testEnv, `cron-rehome-${crypto.randomUUID()}@example.com`, "password123", "Cron Owner");
    const { org } = await createOrg(testEnv, "Cron Org", userId);
    const workspaceId = (await listUserWorkspaces(testEnv, userId, org.id))[0]!.id;
    const cron = testEnv.WORKSPACE_CRON.get(testEnv.WORKSPACE_CRON.idFromName(workspaceId)) as DurableObjectStub<WorkspaceCronDO>;
    const prompt = await cron.createScheduledPrompt({
      workspaceId, name: "Digest", prompt: "Summarize.", cronExpression: "0 9 * * *", createdBy: userId, scheduledByThreadId: "origin",
    });
    const oldThreadId = (await cron.listScheduledPrompts(workspaceId)).find((p) => p.id === prompt.id)!.thread_id;
    // The old thread is still on ChatThreadDO and the runtime refuses its history.
    directRowMock.mockResolvedValueOnce(null);
    moveOnSendMock.mockResolvedValueOnce({ row: null, outcome: { state: "readonly", reason: "too_large" } });

    const run = await cron.runScheduledPromptNow(workspaceId, prompt.id);
    const newThreadId = run!.dispatch.thread_id;
    expect(newThreadId).toBeTruthy();
    expect(newThreadId).not.toBe(oldThreadId);
    expect(startRuntimeTurnMock).toHaveBeenCalledTimes(1);
    const input = startRuntimeTurnMock.mock.calls[0][1];
    expect(input.context).toMatchObject({ threadId: newThreadId });
    expect(input.text).toContain(`/chat/${oldThreadId}`);
    expect(input.text).toContain("Summarize.");
    // The prompt runs in the new thread from now on, and the run points at it.
    expect((await cron.listScheduledPrompts(workspaceId)).find((p) => p.id === prompt.id)!.thread_id).toBe(newThreadId);
    expect((await latestRun(cron, workspaceId, prompt.id)).thread_id).toBe(newThreadId);
  });

  it("keeps the reported outcome on the run in progress, once, and finishes the run with it", async () => {
    const { cron, workspaceId, promptId, runId, threadId } = await startedRun();
    expect(await cron.reportScheduledRunOutcome({ workspaceId, threadId, status: "success", summary: "Digest sent" }))
      .toEqual({ status: "success", text: "Automation outcome recorded: success" });
    expect(await rejection(cron.reportScheduledRunOutcome({ workspaceId, threadId, status: "failed", summary: "again" })))
      .toContain("already reported");
    expect(await cron.finishScheduledRun({ workspaceId, runId, threadId: "another-thread" })).toBe(false);
    expect(await cron.finishScheduledRun({ workspaceId, runId, threadId, completedAt: 5_000 })).toBe(true);
    expect(await latestRun(cron, workspaceId, promptId)).toMatchObject({ status: "success", message: "Digest sent", completed_at: 5_000 });
    // Finished: another end of the same run changes nothing.
    expect(await cron.finishScheduledRun({ workspaceId, runId })).toBe(false);
  });

  it("finishes a run that reported no outcome, or a partial one, or failed, as an error", async () => {
    const silent = await startedRun();
    await silent.cron.finishScheduledRun({ workspaceId: silent.workspaceId, runId: silent.runId });
    expect(await latestRun(silent.cron, silent.workspaceId, silent.promptId)).toMatchObject({
      status: "error", message: "Automation completed without explicitly reporting an outcome",
    });

    const partial = await startedRun();
    await partial.cron.reportScheduledRunOutcome({ workspaceId: partial.workspaceId, threadId: partial.threadId, status: "partial", summary: "2 of 3 sent" });
    await partial.cron.finishScheduledRun({ workspaceId: partial.workspaceId, runId: partial.runId });
    expect(await latestRun(partial.cron, partial.workspaceId, partial.promptId)).toMatchObject({ status: "error", message: "[partial] 2 of 3 sent" });

    const failed = await startedRun();
    await failed.cron.finishScheduledRun({ workspaceId: failed.workspaceId, runId: failed.runId, error: "Provider unavailable" });
    expect(await latestRun(failed.cron, failed.workspaceId, failed.promptId)).toMatchObject({ status: "error", message: "Provider unavailable" });
  });

  it("refuses an outcome when the thread has no scheduled run in progress", async () => {
    const { cron, workspaceId } = await startedRun();
    expect(await rejection(cron.reportScheduledRunOutcome({ workspaceId, threadId: "other-thread", status: "success", summary: "x" })))
      .toContain("No scheduled automation run is active");
  });
});
