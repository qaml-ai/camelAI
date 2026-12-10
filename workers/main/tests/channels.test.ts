import { beforeEach, describe, expect, it, vi } from "vitest";
import { CAMEL_CODE_LLM_MODEL } from "../../../src/lib/llm-provider-config";

const {
  getOrgStubMock,
  getWorkspaceStubMock,
  startInitialUserMessageMock,
  startChannelRuntimeTurnMock,
  pinNewThreadToRuntimeMock,
} = vi.hoisted(() => ({
  getOrgStubMock: vi.fn(),
  getWorkspaceStubMock: vi.fn(),
  startInitialUserMessageMock: vi.fn(),
  startChannelRuntimeTurnMock: vi.fn(async () => null),
  pinNewThreadToRuntimeMock: vi.fn(async () => null),
}));

vi.mock("../src/agent-runtime/channel-turns.js", () => ({
  startChannelRuntimeTurn: startChannelRuntimeTurnMock,
}));

vi.mock("../src/agent-runtime/thread-runtime.js", () => ({
  pinNewThreadToRuntime: pinNewThreadToRuntimeMock,
}));

vi.mock("../src/helpers/stubs.js", () => ({
  getOrgStub: getOrgStubMock,
  getWorkspaceStub: getWorkspaceStubMock,
}));

import {
  appendEmailThreadReferenceIds,
  buildEmailReplyHeaders,
  buildChannelReplySystemMessage,
  enqueueChannelMessage,
  formatEmailMessageIdHeader,
  getChannelDedupeKey,
  getChannelReplyToolName,
  getChannelThreadMapKey,
  getEmailReplyReferenceKey,
  getOrCreateChannelThread,
  handleTerminalChannelRefusal,
} from "../src/channels.js";

function createMockKvStore(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial || {}));
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    _store: store,
  };
}

function defaultOrgModelPickerConfig() {
  return {
    use_platform_defaults: true,
    default_model: null,
    models: [],
  };
}

function defaultWorkspaceModelPickerConfig() {
  return {
    use_org_defaults: true,
    use_platform_defaults: true,
    default_model: null,
    models: [],
  };
}

describe("channels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    startChannelRuntimeTurnMock.mockResolvedValue(null);
  });

  it("preserves the typed daily-limit refusal from the runtime", async () => {
    const refusal = { status: "error", code: "camel_code_daily_limit", error: "Daily limit reached" };
    startChannelRuntimeTurnMock.mockResolvedValue(refusal);
    expect(await enqueueChannelMessage({} as never, {
      channelKind: "slack", threadId: "thread-1", workspaceId: "workspace-1", orgId: "org-1", userId: "user-1", message: "hello",
    })).toEqual(refusal);
  });

  it.each(["slack", "discord", "telegram", "email"])("claims a %s refusal notice once, including failed delivery", async (kind) => {
    const claim = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    getOrgStubMock.mockReturnValue({ claimCamelCodeLimitNotice: claim });
    const reply = vi.fn().mockRejectedValue(new Error("Provider unavailable"));
    const input = {
      result: { status: "error" as const, code: "camel_code_daily_limit", error: "Today's limit reached." },
      kind, workspaceId: "ws-1", orgId: "org-1", messageId: "stable-id", reply,
    };
    const env = { DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only", WORKER_BASE_URL: "https://staging.camelai.dev" } as never;
    expect(await handleTerminalChannelRefusal(env, input)).toBe(true);
    expect(await handleTerminalChannelRefusal(env, input)).toBe(true);
    expect(claim).toHaveBeenCalledWith({ kind, workspaceId: "ws-1", messageId: "stable-id" });
    expect(reply).toHaveBeenCalledExactlyOnceWith("Today's limit reached.\n\nhttps://staging.camelai.dev/settings/organization/billing");
  });

  it("acknowledges daily limits when notice storage fails and leaves other errors retryable", async () => {
    getOrgStubMock.mockReturnValue({ claimCamelCodeLimitNotice: vi.fn().mockRejectedValue(new Error("storage unavailable")) });
    const reply = vi.fn();
    const input = { result: { status: "error" as const, code: "camel_code_daily_limit" }, kind: "slack", workspaceId: "ws-1", orgId: "org-1", messageId: "stable-id", reply };
    expect(await handleTerminalChannelRefusal({} as never, input)).toBe(true);
    expect(reply).not.toHaveBeenCalled();
    expect(await handleTerminalChannelRefusal({} as never, { ...input, result: { status: "error", code: "transient" } })).toBe(false);
  });

  it("starts a direct runtime thread's turn there, not through ChatThreadDO", async () => {
    startChannelRuntimeTurnMock.mockResolvedValue({ status: "accepted" });
    const result = await enqueueChannelMessage(
      { CHAT_THREAD: { idFromName: (id: string) => id, get: () => ({ startInitialUserMessage: startInitialUserMessageMock }) } } as never,
      { channelKind: "slack", threadId: "thread-1", workspaceId: "workspace-1", orgId: "org-1", userId: "owner-1", userName: "Slack U1", message: "hello" },
    );
    expect(result).toEqual({ status: "accepted" });
    expect(startInitialUserMessageMock).not.toHaveBeenCalled();
    expect(startChannelRuntimeTurnMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      threadId: "thread-1",
      channelKind: "slack",
      userId: "owner-1",
      goalSenderId: "owner-1",
      message: "hello",
      systemMessage: expect.stringContaining("await tools.camel__send_slack_message("),
    }));
  });

  it("answers an error, and never reaches ChatThreadDO, when the thread cannot run on the runtime", async () => {
    startChannelRuntimeTurnMock.mockResolvedValueOnce(null);
    const result = await enqueueChannelMessage(
      { CHAT_THREAD: { idFromName: (id: string) => id, get: () => ({ startInitialUserMessage: startInitialUserMessageMock }) } } as never,
      { channelKind: "discord", threadId: "thread-1", workspaceId: "workspace-1", orgId: "org-1", userId: "owner-1", userName: "D", message: "hello" },
    );
    expect(result).toMatchObject({ status: "error" });
    expect(startInitialUserMessageMock).not.toHaveBeenCalled();
  });

  it.each([
    ["discord", CAMEL_CODE_LLM_MODEL, true],
    ["telegram", CAMEL_CODE_LLM_MODEL, true],
    ["discord", "gpt-6-luna", true],
    ["slack", CAMEL_CODE_LLM_MODEL, true],
    ["discord", CAMEL_CODE_LLM_MODEL, undefined],
  ] as const)("pins a new %s thread on %s (inbound: %s) to the runtime", async (kind, model, inbound) => {
    const kv = createMockKvStore();
    const orgStub = {
      getLlmProviderConfig: vi.fn().mockResolvedValue(null),
      getModelPickerConfig: vi.fn().mockResolvedValue({
        use_platform_defaults: false,
        default_model: model,
        models: [{ id: model, added_at: 1 }],
      }),
      createThread: vi.fn().mockResolvedValue({ id: "thread-9", title: "Chat" }),
      getThread: vi.fn().mockResolvedValue({ id: "thread-9", title: "Chat" }),
    };
    getOrgStubMock.mockReturnValue(orgStub);
    getWorkspaceStubMock.mockReturnValue({
      getModelPickerConfig: vi.fn().mockResolvedValue(defaultWorkspaceModelPickerConfig()),
    });
    const getIntegration = vi.fn(async () => ({ id: "int-1", created_by: "owner-1" }));
    const env = { DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      APP_KV: kv,
      WORKSPACE: { idFromName: (id: string) => id, get: () => ({ getIntegration }) },
    } as never;
    const input = {
      kind, workspaceId: "ws-1", orgId: "org-1", connectionId: "int-1",
      remoteConversationId: "42", title: "Chat", createdBy: kind, inbound,
    };
    const firstThread = await getOrCreateChannelThread(env, input);
    expect(firstThread).toEqual({
      threadId: "thread-9", title: "Chat", created: true,
    });
    expect(pinNewThreadToRuntimeMock).toHaveBeenCalledExactlyOnceWith(env, expect.objectContaining({
      orgId: "org-1", workspaceId: "ws-1", threadId: "thread-9",
    }));

    if (inbound === true && (kind === "discord" || kind === "telegram")) {
      startChannelRuntimeTurnMock.mockResolvedValue({ status: "accepted" });
      const send = async (threadId: string, clientMessageId: string) => {
        return await enqueueChannelMessage(env, {
          channelKind: kind, threadId, workspaceId: input.workspaceId,
          orgId: input.orgId, connectionId: input.connectionId, userName: "Channel Sender",
          message: "Hello", clientMessageId,
        });
      };
      const sendToExistingThread = async (clientMessageId: string) => {
        const thread = await getOrCreateChannelThread(env, input);
        expect(thread).toEqual({ threadId: firstThread.threadId, title: "Chat", created: false });
        return await send(thread.threadId, clientMessageId);
      };
      const requestId = `${kind}:message-1`;
      expect(await send(firstThread.threadId, requestId)).toEqual({ status: "accepted" });
      expect(await sendToExistingThread(requestId)).toEqual({ status: "accepted" });
      const nextIds = [`${kind}:message-2`, `${kind}:message-3`];
      expect(await Promise.all(nextIds.map(sendToExistingThread)))
        .toEqual([{ status: "accepted" }, { status: "accepted" }]);
      expect(getIntegration.mock.calls.map((call) => call.slice(0, 1))).toEqual([[input.connectionId], [input.connectionId], [input.connectionId], [input.connectionId]]);
      const requests = startChannelRuntimeTurnMock.mock.calls
        .map((call) => (call as unknown[])[1] as { clientMessageId: string; threadId: string; userId: string });
      expect(requests.map((request) => request.clientMessageId).sort()).toEqual([requestId, requestId, ...nextIds]);
      expect(requests.every((request) => request.threadId === firstThread.threadId && request.userId === "owner-1")).toBe(true);
      expect(orgStub.createThread).toHaveBeenCalledOnce();
      expect(pinNewThreadToRuntimeMock).toHaveBeenCalledOnce();
    }
  });

  it("normalizes channel thread map keys", () => {
    expect(
      getChannelThreadMapKey({
        kind: "telegram",
        workspaceId: "Workspace 1",
        orgId: "org-1",
        connectionId: "Bot #1",
        remoteConversationId: "Chat #123",
      }),
    ).toBe("channel_thread:telegram:workspace_1:bot__1:chat__123");
    expect(
      getChannelThreadMapKey({
        kind: "telegram",
        workspaceId: "Workspace 1",
        orgId: "org-1",
        connectionId: "Bot #2",
        remoteConversationId: "Chat #123",
      }),
    ).toBe("channel_thread:telegram:workspace_1:bot__2:chat__123");
  });

  it("normalizes email reply reference keys shared by ingress and outbound tools", () => {
    expect(getEmailReplyReferenceKey("workspace-1", "<Message.ID+bad@example.com>"))
      .toBe("email_reply_ref:workspace-1:message.id_bad@example.com");
  });

  it("builds safe RFC email reply headers from thread references", () => {
    const references = appendEmailThreadReferenceIds(
      ["<first@example.com>", "second@example.com"],
      "second@example.com",
      "latest@example.com",
    );

    expect(references).toEqual([
      "first@example.com",
      "second@example.com",
      "latest@example.com",
    ]);
    expect(
      buildEmailReplyHeaders({
        inReplyToMessageId: references.at(-1),
        referenceMessageIds: references,
      }),
    ).toEqual({
      "In-Reply-To": "<latest@example.com>",
      References:
        "<first@example.com> <second@example.com> <latest@example.com>",
    });
  });

  it("trims References to Cloudflare Email Service header limits", () => {
    const ids = Array.from(
      { length: 20 },
      (_, index) => `message-${index}-${"a".repeat(500)}@example.com`,
    );
    const latest = ids[ids.length - 1]!;
    const formattedLatest = formatEmailMessageIdHeader(latest)!;

    const headers = buildEmailReplyHeaders({
      inReplyToMessageId: latest,
      referenceMessageIds: ids,
    });

    expect(headers?.["In-Reply-To"]).toBe(formattedLatest);
    expect(headers?.References).toContain(formattedLatest);
    expect(headers?.References).not.toContain(`<${ids[0]!}>`);
    expect(new TextEncoder().encode(headers?.References || "").byteLength)
      .toBeLessThanOrEqual(2048);
  });

  it("keeps generated KV keys below Cloudflare key length limits", () => {
    const longValue = "Very Long Value ".repeat(80);
    expect(
      getChannelThreadMapKey({
        kind: "telegram",
        workspaceId: longValue,
        orgId: "org-1",
        connectionId: longValue,
        remoteConversationId: longValue,
      }).length,
    ).toBeLessThan(512);
    expect(getChannelDedupeKey("slack", longValue, longValue).length)
      .toBeLessThan(512);
    expect(getEmailReplyReferenceKey(longValue, longValue).length)
      .toBeLessThan(512);
  });

  it("builds hidden channel reply instructions for code-tool provider tools", () => {
    expect(getChannelReplyToolName("email")).toBe("send_email");
    expect(getChannelReplyToolName("slack")).toBe("send_slack_message");
    expect(getChannelReplyToolName("telegram")).toBe("send_telegram_message");
    expect(getChannelReplyToolName("discord")).toBe("send_discord_message");

    const message = buildChannelReplySystemMessage("email", {
      userEmail: "user@example.com",
    });

    expect(message).toContain("<camelai system message>");
    expect(message).toContain("call your code tool");
    expect(message).not.toContain("js_exec");
    expect(message).toContain("await tools.send_email");
    expect(message).toContain("user@example.com");
    expect(message).toContain("will not be sent to the external channel automatically");
  });

  it("tells Telegram replies to use the code tool without a chat id", () => {
    const message = buildChannelReplySystemMessage("telegram", {
      userEmail: null,
    });

    expect(message).toContain("await tools.send_telegram_message");
    expect(message).toContain("do not need to provide the channel/chat id");
    expect(message).toContain("originating conversation");
  });

  it("names the reply tool as the agent runtime has it, for a thread on the runtime", () => {
    const message = buildChannelReplySystemMessage("telegram", { userEmail: null }, { runtime: true });
    expect(message).toContain("await tools.camel__send_telegram_message(");
    expect(message).not.toContain("tools.send_telegram_message");
  });

  it("tells Discord replies to use the scoped code-tool provider tool", () => {
    const message = buildChannelReplySystemMessage("discord", {
      userEmail: null,
    });

    expect(message).toContain("await tools.send_discord_message");
    expect(message).toContain("do not need to provide the channel/chat id");
    expect(message).toContain("originating conversation");
  });

  it("reuses an existing channel thread map", async () => {
    const kv = createMockKvStore({
      "channel_thread:slack:workspace-1:slack-int:t1:c1:1700.0001": "thread-1",
    });
    const orgStub = {
      getThread: vi.fn().mockResolvedValue({
        id: "thread-1",
        title: "Existing channel thread",
      }),
      createThread: vi.fn(),
    };
    getOrgStubMock.mockReturnValue(orgStub);

    const result = await getOrCreateChannelThread(
      { APP_KV: kv, DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only" } as never,
      {
        kind: "slack",
        workspaceId: "workspace-1",
        orgId: "org-1",
        connectionId: "slack-int",
        remoteConversationId: "T1:C1:1700.0001",
        title: "New title",
      },
    );

    expect(result).toEqual({
      threadId: "thread-1",
      title: "Existing channel thread",
      created: false,
    });
    expect(orgStub.createThread).not.toHaveBeenCalled();
  });

  it("recreates a channel thread when an existing map points at a missing thread", async () => {
    const key = "channel_thread:slack:workspace-1:slack-int:t1:c1:1700.0001";
    const kv = createMockKvStore({ [key]: "missing-thread" });
    const orgStub = {
      getThread: vi.fn().mockResolvedValue(null),
      getLlmProviderConfig: vi.fn().mockResolvedValue(null),
      getModelPickerConfig: vi.fn().mockResolvedValue(defaultOrgModelPickerConfig()),
      createThread: vi.fn().mockResolvedValue({
        id: "thread-2",
        title: "Recreated channel thread",
      }),
    };
    getOrgStubMock.mockReturnValue(orgStub);
    getWorkspaceStubMock.mockReturnValue({
      getModelPickerConfig: vi.fn().mockResolvedValue(defaultWorkspaceModelPickerConfig()),
    });

    const result = await getOrCreateChannelThread(
      { APP_KV: kv, DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only" } as never,
      {
        kind: "slack",
        workspaceId: "workspace-1",
        orgId: "org-1",
        connectionId: "slack-int",
        remoteConversationId: "T1:C1:1700.0001",
        title: "Recreated channel thread",
        firstUserMessage: "hello again",
      },
    );

    expect(result).toEqual({
      threadId: "thread-2",
      title: "Recreated channel thread",
      created: true,
    });
    expect(kv.delete).toHaveBeenCalledWith(key);
    expect(kv._store.get(key)).toBe("thread-2");
  });

  it("creates a channel thread with the workspace default model", async () => {
    const kv = createMockKvStore();
    const orgStub = {
      getLlmProviderConfig: vi.fn().mockResolvedValue(null),
      getModelPickerConfig: vi.fn().mockResolvedValue(defaultOrgModelPickerConfig()),
      createThread: vi.fn().mockResolvedValue({
        id: "thread-2",
        title: "Telegram chat",
      }),
    };
    const workspaceStub = {
      getModelPickerConfig: vi.fn().mockResolvedValue(defaultWorkspaceModelPickerConfig()),
    };
    getOrgStubMock.mockReturnValue(orgStub);
    getWorkspaceStubMock.mockReturnValue(workspaceStub);

    const result = await getOrCreateChannelThread(
      { APP_KV: kv, DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only" } as never,
      {
        kind: "telegram",
        workspaceId: "workspace-1",
        orgId: "org-1",
        remoteConversationId: "bot-1:chat-9",
        connectionId: "telegram-bot-1",
        title: "Telegram chat",
        createdBy: "telegram",
        firstUserMessage: "hello from Telegram",
        firstRemoteMessageId: "message-1",
      },
    );

    expect(result).toEqual({
      threadId: "thread-2",
      title: "Telegram chat",
      created: true,
    });
    expect(orgStub.createThread).toHaveBeenCalledWith(
      "workspace-1",
      "Telegram chat",
      "telegram",
      "hello from Telegram",
      "gpt-6-luna",
      expect.objectContaining({
        source: "channel",
        channelKind: "telegram",
        channelConnectionId: "telegram-bot-1",
        channelConversationId: "bot-1:chat-9",
        channelMessageId: "message-1",
      }),
    );
    expect(
      kv._store.get(
        "channel_thread:telegram:workspace-1:telegram-bot-1:bot-1:chat-9",
      ),
    ).toBe("thread-2");
  });

  it("passes full first user messages when creating channel threads", async () => {
    const kv = createMockKvStore();
    const longMessage = `${"x".repeat(700)} tail`;
    const orgStub = {
      getLlmProviderConfig: vi.fn().mockResolvedValue(null),
      getModelPickerConfig: vi.fn().mockResolvedValue(defaultOrgModelPickerConfig()),
      createThread: vi.fn().mockResolvedValue({
        id: "thread-long",
        title: "Long Slack chat",
      }),
    };
    getOrgStubMock.mockReturnValue(orgStub);
    getWorkspaceStubMock.mockReturnValue({
      getModelPickerConfig: vi.fn().mockResolvedValue(defaultWorkspaceModelPickerConfig()),
    });

    await getOrCreateChannelThread(
      { APP_KV: kv, DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only" } as never,
      {
        kind: "slack",
        workspaceId: "workspace-1",
        orgId: "org-1",
        remoteConversationId: "T1:C1:1700.0002",
        connectionId: "slack-int",
        title: "Long Slack chat",
        firstUserMessage: `  ${longMessage}  `,
      },
    );

    expect(orgStub.createThread).toHaveBeenCalledWith(
      "workspace-1",
      "Long Slack chat",
      "slack",
      longMessage,
      "gpt-6-luna",
      expect.objectContaining({
        source: "channel",
        channelKind: "slack",
      }),
    );
  });

  it("acts as the member who connected the channel when the sender is no member", async () => {
    startChannelRuntimeTurnMock.mockResolvedValue({ status: "accepted" });
    const getIntegration = vi.fn(async (id: string) => (id === "int-1" ? { id, created_by: "owner-1" } : null));
    const env = { DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      WORKSPACE: {
        idFromName: (workspaceId: string) => workspaceId,
        get: () => ({ getIntegration }),
      },
    } as never;

    await enqueueChannelMessage(env, {
      channelKind: "discord",
      threadId: "thread-1",
      workspaceId: "workspace-1",
      orgId: "org-1",
      connectionId: "int-1",
      userName: "discord-author",
      message: "hi",
    });
    expect(getIntegration).toHaveBeenCalledWith("int-1", expect.any(String));
    expect((startChannelRuntimeTurnMock.mock.calls.at(-1) as unknown[] | undefined)?.[1]).toMatchObject({
      userId: "owner-1",
      userName: "discord-author",
    });

    // A sender who is a member (email) keeps acting as themself.
    await enqueueChannelMessage(env, {
      channelKind: "email",
      threadId: "thread-1",
      workspaceId: "workspace-1",
      orgId: "org-1",
      connectionId: "int-1",
      userId: "member-9",
      message: "hi",
    });
    expect((startChannelRuntimeTurnMock.mock.calls.at(-1) as unknown[] | undefined)?.[1]).toMatchObject({ userId: "member-9" });
  });

  it("starts channel messages on the runtime, with the channel's reply instructions", async () => {
    startChannelRuntimeTurnMock.mockResolvedValue({ status: "accepted" });

    const result = await enqueueChannelMessage(
      {} as never,
      {
        channelKind: "slack",
        threadId: "thread-1",
        workspaceId: "workspace-1",
        orgId: "org-1",
        message: "hello",
      },
    );

    expect(result).toEqual({ status: "accepted" });
    expect(startChannelRuntimeTurnMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      threadId: "thread-1",
      workspaceId: "workspace-1",
      orgId: "org-1",
      channelKind: "slack",
      message: "hello",
      systemMessage: expect.stringContaining("send_slack_message"),
    }));
    expect(startInitialUserMessageMock).not.toHaveBeenCalled();
  });

  it("re-homes a conversation whose thread can never move: a new thread for the channel, a note linking the old one", async () => {
    const kv = createMockKvStore();
    const address = { kind: "slack", workspaceId: "workspace-1", orgId: "org-1", connectionId: "int-1", remoteConversationId: "C1:1.2" };
    await kv.put(getChannelThreadMapKey(address), "thread-old");
    const createThread = vi.fn(async () => ({ id: "thread-new", title: "Deploy help" }));
    getOrgStubMock.mockReturnValue({
      getThread: vi.fn(async (id: string) => id === "thread-old"
        ? { id, title: "Deploy help", created_by: "slack", channel_kind: "slack", channel_connection_id: "int-1", channel_conversation_id: "C1:1.2" }
        : id === "thread-new" ? { id, title: "Deploy help" } : null),
      getLlmProviderConfig: vi.fn().mockResolvedValue(null),
      getModelPickerConfig: vi.fn().mockResolvedValue(defaultOrgModelPickerConfig()),
      createThread,
    });
    getWorkspaceStubMock.mockReturnValue({
      getModelPickerConfig: vi.fn().mockResolvedValue(defaultWorkspaceModelPickerConfig()),
    });
    startChannelRuntimeTurnMock
      .mockResolvedValueOnce({ status: "unmovable", reason: "too_large" } as never)
      .mockResolvedValue({ status: "accepted" } as never);
    const env = { DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only", APP_KV: kv } as never;
    const request = { channelKind: "slack", threadId: "thread-old", workspaceId: "workspace-1", orgId: "org-1", userId: "owner-1", message: "hello" };

    expect(await enqueueChannelMessage(env, request)).toEqual({ status: "accepted" });
    // A new thread for the same channel conversation, pinned, and the mapping points at it.
    expect(createThread).toHaveBeenCalledOnce();
    expect(pinNewThreadToRuntimeMock).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ threadId: "thread-new" }),
    );
    expect(kv._store.get(getChannelThreadMapKey(address))).toBe("thread-new");
    // The message ran there, its first message carrying a note linking the old thread.
    const second = (startChannelRuntimeTurnMock.mock.calls[1] as unknown[])[1] as { threadId: string; systemMessage: string };
    expect(second.threadId).toBe("thread-new");
    expect(second.systemMessage).toContain("continues from the earlier thread \"Deploy help\" (thread-old)");
    expect(second.systemMessage).toContain("/chat/thread-old");

    // A later message on the old thread's other mappings (an email's reply
    // references, say) goes straight to the new thread, with no note and no new thread.
    startChannelRuntimeTurnMock.mockClear();
    expect(await enqueueChannelMessage(env, request)).toEqual({ status: "accepted" });
    expect(startChannelRuntimeTurnMock).toHaveBeenCalledOnce();
    const third = (startChannelRuntimeTurnMock.mock.calls[0] as unknown[])[1] as { threadId: string; systemMessage: string };
    expect(third.threadId).toBe("thread-new");
    expect(third.systemMessage).not.toContain("earlier thread");
    expect(createThread).toHaveBeenCalledOnce();
  });

  it("resolves channel connection owner from OrgDO.getWorkspaceIntegration when userId is omitted", async () => {
    const getWorkspaceIntegration = vi.fn(async () => ({ id: "int-tg-1", created_by: "user-org-owner-1" }));
    getOrgStubMock.mockReturnValue({
      getWorkspaceIntegration,
    });
    startChannelRuntimeTurnMock.mockResolvedValue({ status: "accepted" } as never);
    const env = { DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",} as never;

    const result = await enqueueChannelMessage(env, {
      channelKind: "telegram",
      threadId: "thread-tg-1",
      workspaceId: "workspace-1",
      orgId: "org-1",
      connectionId: "int-tg-1",
      userName: "Alice",
      userEmail: null,
      message: "hi from telegram",
      clientMessageId: "telegram:123",
    });

    expect(result).toEqual({ status: "accepted" });
    expect(getWorkspaceIntegration).toHaveBeenCalledWith("workspace-1", "int-tg-1", expect.any(String));
    expect(startChannelRuntimeTurnMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      threadId: "thread-tg-1",
      workspaceId: "workspace-1",
      orgId: "org-1",
      channelKind: "telegram",
      userId: "user-org-owner-1",
      goalSenderId: null,
    }));
  });

  it("falls back to the legacy WorkspaceDO row, and records the failure, when OrgDO cannot answer", async () => {
    getOrgStubMock.mockReturnValue({
      getWorkspaceIntegration: vi.fn(async () => { throw new Error("org down"); }),
    });
    const getIntegration = vi.fn(async () => ({ id: "int-slack-legacy", created_by: "user-legacy-owner" }));
    const errorPoints: Array<{ blobs?: unknown[] }> = [];
    const eventPoints: Array<{ blobs?: unknown[] }> = [];
    const env = { DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      WORKSPACE: { idFromName: (name: string) => name, get: () => ({ getIntegration }) },
      ERROR_ANALYTICS: { writeDataPoint: (point: { blobs?: unknown[] }) => { errorPoints.push(point); } },
      OBSERVABILITY_EVENTS: { writeDataPoint: (point: { blobs?: unknown[] }) => { eventPoints.push(point); } },
    } as never;
    startChannelRuntimeTurnMock.mockResolvedValue({ status: "accepted" } as never);

    const result = await enqueueChannelMessage(env, {
      channelKind: "slack",
      threadId: "thread-slack-1",
      workspaceId: "workspace-1",
      orgId: "org-1",
      connectionId: "int-slack-legacy",
      userName: "Alice",
      userEmail: null,
      message: "hi from slack",
      clientMessageId: "slack:123",
    });

    expect(result).toEqual({ status: "accepted" });
    expect(getIntegration).toHaveBeenCalledWith("int-slack-legacy", expect.any(String));
    expect(startChannelRuntimeTurnMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: "user-legacy-owner" }));
    expect(errorPoints.map((point) => point.blobs?.[0])).toEqual(["channel_connection_owner_lookup_failed"]);
    expect(errorPoints[0]?.blobs?.[2]).toBe("org_integration");
    expect(eventPoints.map((point) => point.blobs?.[0])).not.toContain("channel_connection_owner_missing");
  });

  it("records a missing owner when neither OrgDO nor WorkspaceDO knows the connection", async () => {
    getOrgStubMock.mockReturnValue({ getWorkspaceIntegration: vi.fn(async () => null) });
    const eventPoints: Array<{ blobs?: unknown[] }> = [];
    const env = { DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      WORKSPACE: { idFromName: (name: string) => name, get: () => ({ getIntegration: vi.fn(async () => null) }) },
      OBSERVABILITY_EVENTS: { writeDataPoint: (point: { blobs?: unknown[] }) => { eventPoints.push(point); } },
    } as never;
    startChannelRuntimeTurnMock.mockResolvedValue({ status: "error", error: "No workspace member to act for this channel message" } as never);

    await enqueueChannelMessage(env, {
      channelKind: "discord",
      threadId: "thread-discord-1",
      workspaceId: "workspace-1",
      orgId: "org-1",
      connectionId: "int-discord-1",
      userName: "Alice",
      userEmail: null,
      message: "hi from discord",
      clientMessageId: "discord:123",
    });

    expect(startChannelRuntimeTurnMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: null }));
    const missing = eventPoints.find((point) => point.blobs?.[0] === "channel_connection_owner_missing");
    expect(missing?.blobs?.slice(9, 11)).toEqual(["workspace-1", "org-1"]);
  });
});
