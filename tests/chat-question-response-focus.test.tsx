import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React from "react";
import { MemoryRouter } from "react-router";
import type { Message } from "@/types";

const mockNavigate = vi.fn();
const mockRevalidate = vi.fn();
const mockSubmit = vi.fn();
const mockFetcherLoad = vi.fn();
let mockBillingStatus = "active";
let mockWorkspace = "ws-1";
let mockOrg = "org-1";

function createFetcher() {
  return {
    state: "idle" as const,
    data: undefined,
    formData: undefined,
    submit: vi.fn(),
    load: mockFetcherLoad,
  };
}

vi.mock("react-router", async () => {
  const actual =
    await vi.importActual<typeof import("react-router")>("react-router");
  return {
    ...actual,
    useNavigate: () => mockNavigate,
    useLocation: () => ({
      pathname: "/chat/thread-1",
      search: "",
      hash: "",
      state: null,
      key: "default",
    }),
    useRevalidator: () => ({
      state: "idle" as const,
      revalidate: mockRevalidate,
    }),
    useNavigation: () => ({ state: "idle", formData: undefined }),
    useFetcher: () => createFetcher(),
    useSubmit: () => mockSubmit,
  };
});

const mockToast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn(), success: vi.fn() }));

vi.mock("sonner", () => ({
  toast: mockToast,
}));

vi.mock("@/hooks/use-auth-data", () => ({
  useOptionalAuthData: () => ({ currentOrg: { id: "org-1" } }),
  useAuthData: () => ({
    user: { id: "user-1", name: "Illiana" },
    currentWorkspace: { id: mockWorkspace, name: "Workspace" },
    currentOrg: { id: mockOrg, name: "Org", billing_status: mockBillingStatus },
    orgs: [{ org_id: "org-1", role: "owner" }],
  }),
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

vi.mock("@/components/page-header", () => ({
  PageHeader: () => null,
}));

vi.mock("@/components/prompt-input", () => ({
  PromptInput: ({
    value,
    onChange,
    onSubmit,
    onStop,
    textareaRef,
  }: {
    value: string;
    onChange: (value: string) => void;
    onSubmit: () => void;
    onStop?: () => void;
    textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  }) => (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <textarea
        aria-label="Prompt"
        ref={textareaRef}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      <button type="submit">Send message</button>
      {onStop && <button type="button" onClick={onStop}>Stop generating</button>}
    </form>
  ),
}));

vi.mock("@/components/ask-user-question", () => ({
  AskUserQuestion: ({
    onSubmit,
  }: {
    onSubmit: (answers: Record<string, string>) => void;
  }) => (
    <button
      type="button"
      onClick={() => onSubmit({ "Which framework do you want?": "Remix" })}
    >
      Answer question
    </button>
  ),
}));

vi.mock("@/components/message-bubble", () => ({
  MessageBubble: ({ message }: { message: { clientMessageId?: string } }) => <span>{message.clientMessageId}</span>,
  isInterruptMessage: () => false,
  parseSlashCommand: () => null,
  parseLocalCommandStdout: () => null,
}));

vi.mock("@/components/loading-dots", () => ({
  LoadingDots: () => null,
}));

vi.mock("@/components/welcome-screen", () => ({
  WelcomeScreen: () => null,
}));

vi.mock("@/components/floating-todo", () => ({
  FloatingTodoList: () => null,
}));

vi.mock("@/components/chat-share-status-button", () => ({
  ShareStatusButton: ({ onStatusChange }: { onStatusChange: (value: boolean) => void }) => (
    <button onClick={() => onStatusChange(true)}>Report public visibility</button>
  ),
}));

vi.mock("@/components/connection-setup-prompt", () => ({
  ConnectionSetupPrompt: () => null,
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({ children, ...props }: React.ComponentProps<"button">) => (
    <button {...props}>{children}</button>
  ),
}));

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

vi.mock("@/components/ui/tabs", () => ({
  Tabs: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TabsList: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TabsTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  ResizablePanel: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  ResizableHandle: () => null,
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  DropdownMenuRadioGroup: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  DropdownMenuRadioItem: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

// Chat reads a thread through the runtime connection (`useRuntimeThread`).
// Mock the hook so tests can drive the connection directly.
const agentRuntime = vi.hoisted(() => {
  type AgentOptions = {
    agent: string;
    name: string;
    enabled?: boolean;
    onOpen?: () => void;
    onStateUpdate?: (state: unknown) => void;
    onSendAborted?: (id: string, text: string) => void;
  };

  class MockAgentClient {
    static instances: MockAgentClient[] = [];

    options: AgentOptions;
    // 0 = CONNECTING, 1 = OPEN, 3 = CLOSED.
    readyState = 0;
    readonly transport = "poll" as const;
    send = vi.fn();
    call = vi.fn(
      async (
        _method: string,
        _args?: unknown[],
        _options?: { timeout?: number },
      ): Promise<unknown> => undefined,
    );
    reconnect = vi.fn();

    constructor(options: AgentOptions) {
      this.options = options;
      MockAgentClient.instances.push(this);
    }

    emitOpen() {
      this.readyState = 1;
      this.options.onOpen?.();
    }

    emitStateUpdate(state: unknown) {
      this.options.onStateUpdate?.(state);
    }

    emitClose() {
      this.readyState = 3;
    }
  }

  const registry = new Map<string, MockAgentClient>();
  const chat = {
    messages: [] as Message[],
    status: "ready",
    isStreaming: false,
    isStallClamped: false,
    streamingMessageId: null,
  };

  function useRuntimeThread(options: {
    threadId?: string;
    enabled: boolean;
    callbacks: { current: { onOpen(): void; onStateUpdate(state: unknown): void; onSendAborted?(id: string, text: string): void } };
  }) {
    const key = options.threadId ?? "none";
    const clientOptions: AgentOptions = {
      agent: "chat-thread",
      name: key,
      enabled: options.enabled,
      onOpen: () => options.callbacks.current.onOpen(),
      onStateUpdate: (state) => options.callbacks.current.onStateUpdate(state),
      onSendAborted: (id, text) => options.callbacks.current.onSendAborted?.(id, text),
    };
    let instance = registry.get(key);
    if (!instance) {
      instance = new MockAgentClient(clientOptions);
      registry.set(key, instance);
    } else {
      // Refresh the captured callbacks so emits run the latest handlers.
      instance.options = clientOptions;
    }
    return { client: instance, chat, hasOlder: false, loadOlder: async () => false, reconnecting: false };
  }

  function reset() {
    registry.clear();
    MockAgentClient.instances = [];
    chat.isStreaming = false;
    chat.messages = [];
  }

  return { useRuntimeThread, reset, MockAgentClient, chat };
});

vi.mock("@/lib/use-runtime-thread", () => ({
  CLIENT_OPEN: 1,
  useRuntimeThread: agentRuntime.useRuntimeThread,
}));

import Chat from "@/components/Chat";
import { CAMEL_CODE_LLM_MODEL } from "@/lib/llm-provider-config";
import { loadDraft, writeDraft, writeDeliveryDraft, loadDeliveryDraft } from "@/hooks/use-draft-persistence";
import { readOnlyMoveNotice } from "@/components/chat/chat-moving-notice";

const RATE_LIMIT_ERROR =
  '429 {"error":{"type":"rate_limit_error","message":"Type 2b rate limited. Please try again later."}}';

type MockAgentClient = InstanceType<typeof agentRuntime.MockAgentClient>;

function getMainAgent(): MockAgentClient {
  const agent = agentRuntime.MockAgentClient.instances.find(
    (candidate) =>
      candidate.options.agent === "chat-thread" &&
      candidate.options.name === "thread-1",
  );
  if (!agent) {
    throw new Error("Main chat agent was not created");
  }

  return agent;
}

describe("Chat AskUserQuestion composer focus", () => {
  beforeAll(() => {
    if (!HTMLElement.prototype.scrollTo) {
      Object.defineProperty(HTMLElement.prototype, "scrollTo", {
        value: vi.fn(),
        writable: true,
      });
    }

    if (!HTMLElement.prototype.scrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
        value: vi.fn(),
        writable: true,
      });
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    agentRuntime.reset();
    mockBillingStatus = "active";
    mockWorkspace = "ws-1";
    mockOrg = "org-1";
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["app quota", "model fallback", "unlock premium"])("redirects the past-due Chat %s upgrade to billing", async source => {
    mockBillingStatus = "past_due";
    const user = userEvent.setup();
    const app = { kind: "app", scriptName: "shop", isPublic: false } as const;
    render(<Chat isOrgAdmin billingAccessMode="camel_free" workspaceId="ws-1"
      threadId={source === "unlock premium" ? undefined : "thread-1"} threadModel={CAMEL_CODE_LLM_MODEL}
      initialPreviewTabs={[app]} initialActiveTabId="app:shop" />, { wrapper: MemoryRouter });
    if (source === "unlock premium") {
      await user.click(await screen.findByRole("button", { name: "See premium models" }));
      await user.click(await screen.findByRole("button", { name: "See plans" }));
    } else {
      if (source === "app quota") {
        act(() => window.dispatchEvent(new MessageEvent("message", { data: { type: "chiridion-preview-error", status: 429 } })));
      } else {
        act(() => getMainAgent().emitStateUpdate({ modelFallbackNotice: {
          id: "fallback", fromModel: "premium", toModel: CAMEL_CODE_LLM_MODEL, reason: "hosted_credits_exhausted", createdAt: 1,
        } }));
      }
      await user.click(await screen.findByRole("button", { name: "Upgrade plan" }));
    }
    expect(mockNavigate).toHaveBeenCalledWith("/settings/organization/billing");
    expect(screen.queryByRole("dialog", { name: /Choose your plan|Upgrade to raise your app limits/ })).toBeNull();
  });

  it("persists a visibility correction once without activating the app tab", async () => {
    const user = userEvent.setup();
    const app = { kind: "app", scriptName: "shop", isPublic: false } as const;
    const corrected = { ...app, isPublic: true };
    const postMessage = vi.fn();
    vi.stubGlobal("BroadcastChannel", class { postMessage = postMessage; close() {} });
    const previewRequest = vi.fn(async (_request: RequestInit) => Response.json({
      preview: { tabs: [corrected], activeTabId: "app:shop" }, previewVersion: 1,
    }));
    vi.stubGlobal("fetch", async (url: string, request: RequestInit) =>
      url === "/api/threads/thread-1/preview?workspaceId=ws-1" ? previewRequest(request) : Response.json({}));
    render(<Chat threadId="thread-1" workspaceId="ws-1" initialMessages={[]} initialPreviewTabs={[app]} />);
    const button = screen.getByRole("button", { name: "Report public visibility" });

    await user.click(button);
    expect(previewRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: "PATCH" }));
    expect(JSON.parse(String(previewRequest.mock.calls[0][0].body))).toEqual({
      op: "open", target: corrected, activate: false, workspaceId: "ws-1",
    });
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ tabs: [corrected], previewVersion: 1 });

    await user.click(button);
    expect(previewRequest).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it("reloads the mounted app iframe after an identical agent re-open at run end", async () => {
    const app = { kind: "app", scriptName: "shop", isPublic: false } as const;
    const props = { threadId: "thread-1", workspaceId: "ws-1", initialMessages: [], initialPreviewTabs: [app] };
    const fetcher = vi.fn(async () => Response.json({
      preview: { tabs: [app], activeTabId: "app:shop" }, previewVersion: 1, agentAdditions: { "app:shop": 1 },
    }));
    vi.stubGlobal("fetch", fetcher);
    agentRuntime.chat.isStreaming = true;
    const page = render(<Chat {...props} />);
    const iframe = screen.getByTitle("Deployed App Preview");
    agentRuntime.chat.isStreaming = false;
    page.rerender(<Chat {...props} />);
    await waitFor(() => expect(screen.getByTitle("Deployed App Preview")).not.toBe(iframe));
    expect(fetcher).toHaveBeenCalledWith("/api/threads/thread-1/preview?workspaceId=ws-1", expect.anything());
  });

  it("returns focus to the composer after sending a question response", async () => {
    const user = userEvent.setup();

    render(
      <Chat
        threadId="thread-1"
        workspaceId="ws-1"
        initialMessages={[]}
        isLoadingMessages
      />,
    );

    const agent = getMainAgent();
    act(() => {
      agent.emitOpen();
    });

    const prompt = screen.getByLabelText("Prompt");
    prompt.focus();
    expect(prompt).toHaveFocus();

    act(() => {
      agent.emitStateUpdate({
        pendingQuestion: {
          questionId: "question-1",
          questions: [
            {
              header: "Framework",
              question: "Which framework do you want?",
              multiSelect: false,
              options: [
                { label: "Next.js", description: "" },
                { label: "Remix", description: "" },
              ],
            },
          ],
        },
      });
    });

    await user.click(screen.getByRole("button", { name: "Answer question" }));

    expect(agent.call).toHaveBeenCalledWith("answerQuestion", [
      "question-1",
      { "Which framework do you want?": "Remix" },
    ]);

    await waitFor(() => {
      expect(screen.getByLabelText("Prompt")).toHaveFocus();
    });
  });

  it("submits a pending draft once, allowing steering and a later identical send", async () => {
    render(<Chat threadId="thread-1" workspaceId="ws-1" initialMessages={[]} />);
    const agent = getMainAgent();
    act(() => agent.emitOpen());
    let accept!: (result: unknown) => void;
    const pending = new Promise(resolve => { accept = resolve; });
    agent.call.mockImplementation(() => pending);
    const prompt = screen.getByLabelText("Prompt");
    const submit = () => fireEvent.submit(prompt.closest("form")!);
    const draft = (value: string) => fireEvent.change(prompt, { target: { value } });
    const sends = () => agent.call.mock.calls.filter(([method]) => method === "sendMessage");

    draft("update");
    for (let i = 0; i < 27; i++) submit();
    expect(sends()).toHaveLength(1);
    expect(prompt).toHaveValue("update");
    draft("change direction");
    submit();
    expect(sends()).toHaveLength(2);
    await act(async () => accept({ status: "accepted" }));
    expect(prompt).toHaveValue("");
    draft("update");
    await act(async () => { submit(); });
    expect(sends().map(([, args]) => args![0])).toEqual(["update", "change direction", "update"]);
    expect(new Set(sends().map(([, args]) => args![1])).size).toBe(3);
  });

  it("queues one offline submit even when another tab has the same text pending", async () => {
    render(<Chat threadId="thread-1" workspaceId="ws-1" initialMessages={[]} />);
    const agent = getMainAgent();
    agent.call.mockResolvedValue({ status: "accepted" });
    writeDeliveryDraft("user-1", "ws-1", "thread-1", "peer", "same", []);
    const prompt = screen.getByLabelText("Prompt");
    fireEvent.change(prompt, { target: { value: "same" } });
    fireEvent.submit(prompt.closest("form")!);
    fireEvent.submit(prompt.closest("form")!);
    expect(agent.call).not.toHaveBeenCalled();
    await act(async () => agent.emitOpen());
    expect(agent.call).toHaveBeenCalledOnce();
    expect(agent.call.mock.calls[0]?.[1]).toEqual(["same", expect.stringMatching(/^client_/)]);
  });

  it("reconnects and retransmits an unacknowledged send instead of restoring it as failed", async () => {
    const user = userEvent.setup();
    let rejectFirstSend: (error: Error) => void = () => {};

    render(
      <Chat
        threadId="thread-1"
        workspaceId="ws-1"
        initialMessages={[]}
      />,
    );

    const agent = getMainAgent();
    agent.call
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirstSend = reject;
          }),
      )
      .mockResolvedValueOnce({ status: "accepted" });

    act(() => {
      agent.emitOpen();
    });

    const prompt = screen.getByLabelText("Prompt");
    await user.type(prompt, "keep this message");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(agent.call).toHaveBeenCalledWith(
      "sendMessage",
      ["keep this message", expect.stringMatching(/^client_/)],
      { timeout: 15_000 },
    );
    expect(prompt).toHaveValue("keep this message");

    await act(async () => {
      rejectFirstSend(new Error("Connection closed"));
      await Promise.resolve();
    });

    expect(agent.reconnect).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveValue("keep this message");

    act(() => {
      agent.emitClose();
      agent.emitOpen();
    });

    await waitFor(() => {
      const sends = agent.call.mock.calls.filter(
        ([method]) => method === "sendMessage",
      );
      expect(sends).toHaveLength(2);
      expect(sends[1]?.[1]).toEqual(sends[0]?.[1]);
      expect(prompt).toHaveValue("");
    });

    expect(screen.queryByText(/restored your message/i)).not.toBeInTheDocument();
  });

  function openChat() {
    const chat = () => <Chat threadId="thread-1" workspaceId={mockWorkspace} initialMessages={[]} />;
    const page = render(chat());
    const agent = getMainAgent();
    act(() => agent.emitOpen());
    const prompt = screen.getByLabelText("Prompt");
    const type = (value: string) => fireEvent.change(prompt, { target: { value } });
    const submit = (value: string) => {
      type(value);
      fireEvent.submit(prompt.closest("form")!);
    };
    const sends = () => agent.call.mock.calls.filter(([method]) => method === "sendMessage").map(([, args]) => args as [string, string]);
    return { agent, prompt, type, submit, sends, refresh: () => page.rerender(chat()), unmount: page.unmount };
  }

  it("only retries the lost acknowledgement, never a slow request alongside it", async () => {
    const { agent, submit, sends, prompt } = openChat();
    let accept!: (result: unknown) => void;
    agent.call.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }))
      .mockRejectedValueOnce(new Error("lost"))
      .mockResolvedValue({ status: "accepted" });
    await act(async () => {
      submit("slow");
      submit("lost");
    });
    await act(async () => agent.emitOpen());
    expect(sends()).toEqual([["slow", expect.any(String)], ["lost", sends()[1][1]], ["lost", sends()[1][1]]]);
    expect(prompt).toHaveValue("");
    await act(async () => accept({ status: "accepted" }));
  });

  it.each(["refusal", "turn end", "turn failure"])("keeps the newer send and its draft after an earlier %s", async event => {
    const { agent, submit, sends, prompt, refresh } = openChat();
    let settle!: (result: unknown) => void;
    let accept!: (result: unknown) => void;
    agent.call.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    submit("first");
    agentRuntime.chat.isStreaming = true;
    refresh();
    submit("still awaiting acknowledgement");
    const id = sends()[1][1];
    if (event === "refusal") {
      await act(async () => settle({ status: "busy" }));
    } else {
      await act(async () => settle({ status: "accepted" }));
      if (event === "turn failure") {
        act(() => agent.emitStateUpdate({ lastError: { id: "old", error: "Model failed" } }));
      }
      agentRuntime.chat.isStreaming = false;
      refresh();
    }
    expect(prompt).toHaveValue("still awaiting acknowledgement");
    expect(loadDeliveryDraft("user-1", "ws-1", "thread-1")?.clientMessageId).toBe(id);
    expect(screen.getByText(id)).toBeInTheDocument();
    submit("still awaiting acknowledgement");
    expect(sends()).toHaveLength(2);
    await act(async () => accept({ status: "accepted" }));
    expect(prompt).toHaveValue("");
  });

  it("treats a persisted echo as confirmation before a late HTTP failure", async () => {
    const { agent, submit, sends, prompt, refresh, type } = openChat();
    let lose!: (error: Error) => void;
    agent.call.mockImplementationOnce(() => new Promise((_, reject) => { lose = reject; }));
    submit("arrived");
    const [content, id] = sends()[0];
    agentRuntime.chat.messages = [{ id, clientMessageId: id, role: "user", content, thread_id: "thread-1", created_at: Date.now() }];
    refresh();
    expect(prompt).toHaveValue("");
    type("a newer draft");
    await act(async () => lose(new Error("Response lost")));
    act(() => agent.emitOpen());
    expect(sends()).toHaveLength(1);
    expect(agent.reconnect).not.toHaveBeenCalled();
    expect(prompt).toHaveValue("a newer draft");
  });

  it("does not erase a later identical draft at the end of a turn", async () => {
    const { agent, submit, prompt, type, refresh } = openChat();
    agent.call.mockResolvedValue({ status: "accepted" });
    await act(async () => submit("go on"));
    agentRuntime.chat.isStreaming = true;
    refresh();
    type("go on");
    agentRuntime.chat.isStreaming = false;
    refresh();
    expect(prompt).toHaveValue("go on");
  });

  it("drops pending work and late callbacks at the organization boundary", async () => {
    const { agent, submit, sends, refresh } = openChat();
    let lose!: (error: Error) => void;
    agent.call.mockImplementationOnce(() => new Promise((_, reject) => { lose = reject; }));
    submit("private to this workspace");
    mockOrg = "org-2";
    mockWorkspace = "ws-2";
    refresh();
    await act(async () => lose(new Error("Response lost")));
    act(() => agent.emitOpen());
    expect(sends()).toHaveLength(1);
    expect(agent.reconnect).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Prompt")).toHaveValue("");
    expect(screen.queryByText(sends()[0][1])).not.toBeInTheDocument();
    expect(loadDraft("user-1", "ws-2", "thread-1")).toBeNull();
  });

  it.each([false, true])("restores this tab’s uncertain delivery on remount, already echoed: %s", async echoed => {
    const first = openChat();
    first.agent.call.mockImplementationOnce(() => new Promise(() => {}));
    first.submit("check once");
    const [content, id] = first.sends()[0];
    first.unmount();
    agentRuntime.reset();
    if (echoed) {
      agentRuntime.chat.messages = [{ role: "user", id, clientMessageId: id, thread_id: "thread-1", content, created_at: Date.now() }];
    }
    const second = openChat();
    expect(second.sends()).toHaveLength(0);
    if (echoed) {
      expect(second.prompt).toHaveValue("");
      expect(screen.queryByRole("button", { name: /retry delivery/i })).not.toBeInTheDocument();
      expect(loadDeliveryDraft("user-1", "ws-1", "thread-1")).toBeNull();
    } else {
      expect(second.prompt).toHaveValue(content);
      second.agent.call.mockResolvedValueOnce({ status: "accepted" });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: /retry delivery/i })); });
      expect(second.sends()).toEqual([[content, id]]);
      expect(second.prompt).toHaveValue("");
    }
  });

  it("pauses after repeated failures and retries only that delivery with its original id", async () => {
    const { agent, submit, sends, prompt, type } = openChat();
    agent.call.mockRejectedValue(new Error("Offline"));
    await act(async () => submit("one message"));
    for (let open = 0; open < 5; open++) await act(async () => agent.emitOpen());
    expect(sends()).toHaveLength(3);
    expect(prompt).toHaveValue("one message");
    type("another draft");
    agent.call.mockResolvedValue({ status: "accepted" });
    const retry = screen.getByRole("button", { name: /retry delivery/i });
    await act(async () => {
      fireEvent.click(retry);
      fireEvent.click(retry);
    });
    expect(sends()).toEqual(Array(4).fill(sends()[0]));
    expect(prompt).toHaveValue("another draft");
    expect(prompt).toHaveFocus();
    expect(screen.queryByRole("button", { name: /retry delivery/i })).not.toBeInTheDocument();
  });

  it.each([false, true])("Stop pauses automatic retries even with a POST still in flight: %s", async inFlight => {
    const { agent, submit, sends, prompt } = openChat();
    let lose!: (error: Error) => void;
    let stopped!: () => void;
    agent.call.mockImplementationOnce(() => new Promise((_, reject) => { lose = reject; }))
      .mockImplementationOnce(() => new Promise(resolve => { stopped = () => resolve({ stopped: true }); }))
      .mockRejectedValue(new Error("Still offline"));
    submit("unknown result");
    if (!inFlight) await act(async () => lose(new Error("lost")));
    const stop = screen.getByRole("button", { name: "Stop generating" });
    fireEvent.click(stop);
    fireEvent.click(stop);
    expect(agent.call.mock.calls.filter(([method]) => method === "requestStop")).toHaveLength(1);
    await act(async () => {
      if (inFlight) lose(new Error("lost"));
      stopped();
    });
    await act(async () => agent.emitOpen());
    expect(sends()).toHaveLength(1);
    const retry = screen.getByRole("button", { name: /retry delivery/i });
    await act(async () => { fireEvent.click(retry); });
    await act(async () => agent.emitOpen());
    expect(sends()).toEqual([sends()[0], sends()[0]]);
    expect(prompt).toHaveValue("unknown result");
    expect(screen.getByRole("button", { name: /retry delivery/i })).toBeEnabled();
  });

  it.each([false, true])("handles an initial send discovered after opening the thread, already echoed: %s", async echoed => {
    const page = render(<Chat threadId="thread-1" workspaceId="ws-1" initialMessages={[]} />);
    const agent = getMainAgent();
    agent.call.mockResolvedValue({ status: "accepted" });
    act(() => agent.emitOpen());
    const initialSend = { clientMessageId: "initial_1", text: "Hello" };
    if (echoed) {
      agentRuntime.chat.messages = [{
        id: "initial_1", clientMessageId: "initial_1", role: "user", thread_id: "thread-1", content: "Hello", created_at: 1,
      }];
    }
    await act(async () => {
      page.rerender(<Chat threadId="thread-1" workspaceId="ws-1" initialMessages={[]} initialSend={initialSend} />);
    });
    expect(agent.call).toHaveBeenCalledTimes(echoed ? 0 : 1);
    await act(async () => agent.emitOpen());
    expect(agent.call).toHaveBeenCalledTimes(echoed ? 0 : 1);
  });

  it("keeps a rejected message in the composer without reconnecting", async () => {
    const user = userEvent.setup();

    render(
      <Chat
        threadId="thread-1"
        workspaceId="ws-1"
        initialMessages={[]}
      />,
    );

    const agent = getMainAgent();
    agent.call.mockResolvedValueOnce({
      status: "busy",
      error: "Thread is busy",
    });
    act(() => agent.emitOpen());

    const prompt = screen.getByLabelText("Prompt");
    await user.type(prompt, "try this later");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(prompt).toHaveValue("try this later"));
    expect(agent.reconnect).not.toHaveBeenCalled();
  });

  it("does not restore an accepted message after a later agent error", async () => {
    const user = userEvent.setup();

    render(
      <Chat
        threadId="thread-1"
        workspaceId="ws-1"
        initialMessages={[]}
      />,
    );

    const agent = getMainAgent();
    agent.call.mockResolvedValueOnce({ status: "accepted" });
    act(() => agent.emitOpen());

    const prompt = screen.getByLabelText("Prompt");
    await user.type(prompt, "already accepted");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(prompt).toHaveValue(""));

    act(() => {
      agent.emitStateUpdate({
        lastError: {
          id: "post-accept-error",
          error: "The model failed after accepting the message",
        },
      });
    });

    expect(prompt).toHaveValue("");
  });

  it("restores the editable draft and its upload after an accepted follow-up is cancelled", async () => {
    const file = { id: "file-1", name: "report.csv", path: "uploads/report.csv", status: "complete" as const };
    writeDraft("user-1", "ws-1", "thread-1", "Read this", [file]);
    const { agent, submit, sends, prompt } = openChat();
    agent.call.mockResolvedValue({ status: "accepted" });
    await act(async () => submit("Read this"));
    const [content, id] = sends()[0];
    expect(content).toContain("uploads/report.csv");
    expect(prompt).toHaveValue("");
    act(() => agent.options.onSendAborted!(id, content));
    expect(prompt).toHaveValue("Read this");
    await act(async () => submit("Read that file"));
    expect(sends()[1][0]).toBe(content.replace("Read this", "Read that file"));
  });

  it.each([false, true])("recovers an aborted message when the composer has newer text: %s", async occupied => {
    const user = userEvent.setup();
    render(<Chat threadId="thread-1" workspaceId="ws-1" initialMessages={[]} />);
    const agent = getMainAgent();
    agent.call.mockResolvedValueOnce({ status: "accepted" });
    act(() => agent.emitOpen());
    const prompt = screen.getByLabelText("Prompt");
    await user.type(prompt, "queued");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(prompt).toHaveValue(""));
    if (occupied) await user.type(prompt, "new work");
    const args = agent.call.mock.calls.find(([method]) => method === "sendMessage")![1]!;
    expect(screen.getByText(String(args[1]))).toBeInTheDocument();
    act(() => agent.options.onSendAborted!(String(args[1]), String(args[0])));
    expect(screen.queryByText(String(args[1]))).not.toBeInTheDocument();
    const notice = "Your queued message didn't run because the chat was stopped.";
    if (occupied) {
      expect(prompt).toHaveValue("new work");
      expect(mockToast.info).toHaveBeenCalledWith(notice, { action: { label: "Copy", onClick: expect.any(Function) } });
      await mockToast.info.mock.lastCall![1].action.onClick();
      expect(await navigator.clipboard.readText()).toBe("queued");
      expect(mockToast.success).toHaveBeenCalledWith("Copied");
    } else {
      expect(prompt).toHaveValue("queued");
      expect(mockToast.info).toHaveBeenCalledWith(`${notice} It's back in the message box.`);
    }
  });

  it.each(["accepted", "lost"])("ignores a late %s delivery response after Stop and preserves a newer shared draft", async result => {
    const user = userEvent.setup();
    const page = render(<Chat threadId="thread-1" workspaceId="ws-1" initialMessages={[]} />);
    const agent = getMainAgent();
    let settle!: () => void;
    agent.call.mockImplementationOnce(() => new Promise((resolve, reject) => {
      settle = () => result === "accepted" ? resolve({ status: "accepted" }) : reject(new Error("Response lost"));
    }));
    act(() => agent.emitOpen());
    const prompt = screen.getByLabelText("Prompt");
    await user.type(prompt, "queued");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await user.clear(prompt);
    writeDraft("user-1", "ws-1", "thread-1", "peer editing", []);
    const args = agent.call.mock.calls.find(([method]) => method === "sendMessage")![1]!;
    await act(async () => {
      agent.options.onSendAborted!(String(args[1]), String(args[0]));
      settle();
    });
    expect(prompt).toHaveValue("queued");
    expect(agent.reconnect).not.toHaveBeenCalled();
    page.unmount();
    expect(loadDraft("user-1", "ws-1", "thread-1")?.text).toBe("peer editing");
  });

  it("clears the submitted composer while preserving another tab's drafts through ack and error", async () => {
    const user = userEvent.setup();
    render(<Chat threadId="thread-1" workspaceId="ws-1" initialMessages={[]} />);
    const agent = getMainAgent();
    let accept!: (result: unknown) => void;
    agent.call.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
    act(() => agent.emitOpen());
    const prompt = screen.getByLabelText("Prompt");
    await user.type(prompt, "sent");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    writeDraft("user-1", "ws-1", "thread-1", "peer editing", []);
    writeDeliveryDraft("user-1", "ws-1", "thread-1", "peer", "peer sending", []);
    await act(async () => accept({ status: "accepted" }));
    expect(prompt).toHaveValue("");
    act(() => agent.emitStateUpdate({ lastError: { id: "first", error: "runtime error" } }));
    act(() => agent.emitStateUpdate({ lastError: { id: "second", error: "runtime error" } }));
    expect(prompt).toHaveValue("");
    expect(loadDeliveryDraft("user-1", "ws-1", "thread-1")).toMatchObject({ clientMessageId: "peer", acceptedAt: null });
    expect(loadDraft("user-1", "ws-1", "thread-1")?.text).toBe("peer editing");
  });

  it("sends a new thread's first message from the page, under its initial id, once", async () => {
    render(
      <Chat
        threadId="thread-1"
        workspaceId="ws-1"
        initialMessages={[]}
        initialSend={{ clientMessageId: "initial_thread-1", text: "Build a dashboard" }}
      />,
    );

    const agent = getMainAgent();
    agent.call.mockResolvedValue({ status: "accepted" });
    act(() => agent.emitOpen());

    await waitFor(() => {
      expect(agent.call).toHaveBeenCalledWith(
        "sendMessage",
        ["Build a dashboard", "initial_thread-1"],
        { timeout: 15_000 },
      );
    });
    // A reopen after it was accepted does not send it again.
    act(() => agent.emitOpen());
    expect(agent.call.mock.calls.filter(([method]) => method === "sendMessage")).toHaveLength(1);
    expect(screen.getByLabelText("Prompt")).toHaveValue("");
  });

  it("puts a refused first message back in the composer with its error", async () => {
    render(
      <Chat
        threadId="thread-1"
        workspaceId="ws-1"
        initialMessages={[]}
        initialSend={{ clientMessageId: "initial_thread-1", text: "Build a dashboard" }}
      />,
      { wrapper: MemoryRouter },
    );

    const agent = getMainAgent();
    agent.call.mockResolvedValueOnce({ status: "error", error: "Your organization is out of credits." });
    act(() => agent.emitOpen());

    await waitFor(() => expect(screen.getByLabelText("Prompt")).toHaveValue("Build a dashboard"));
    expect(await screen.findByText(/out of credits/)).toBeInTheDocument();
  });

  it("shows the provider message for a rate-limit error via agent state", async () => {
    render(
      <Chat
        threadId="thread-1"
        workspaceId="ws-1"
        initialMessages={[]}
        llmProvider="anthropic"
      />,
    );

    const agent = getMainAgent();
    act(() => {
      agent.emitOpen();
      agent.emitStateUpdate({
        lastError: {
          id: "error-1",
          error: RATE_LIMIT_ERROR,
          billingSource: "byok",
          provider: "bedrock",
          status: null,
          errorType: null,
        },
      });
    });

    // Rate limits are no longer special-cased into a per-provider card, so the
    // provider's own wording reaches the user and no wait is invented.
    expect(await screen.findByText(/rate limited/)).toBeInTheDocument();
    expect(screen.queryByText(/60 seconds/)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Bedrock console/ })).toBeNull();
  });

  it("shows a thread that could not move read-only: its note, no composer, and no connection", () => {
    render(
      <Chat
        threadId="thread-1"
        workspaceId="ws-1"
        initialMessages={[
          { id: "m1", thread_id: "thread-1", role: "user", content: "hello", created_at: 1 },
        ]}
        readOnly
        readOnlyNotice={readOnlyMoveNotice("too_large", true)}
      />,
    );

    expect(
      screen.getByRole("note"),
    ).toHaveTextContent(
      "It is too large to move to camelAI's new chat engine, so it is read-only. Start a new chat to continue. Only its most recent messages are shown.",
    );
    expect(screen.queryByLabelText("Prompt")).not.toBeInTheDocument();
    expect(getMainAgent().options.enabled).toBe(false);
  });
});
