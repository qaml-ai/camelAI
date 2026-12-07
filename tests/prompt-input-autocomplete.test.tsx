import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState, type ReactNode } from "react";
import { AutocompleteError, type CompletionProvider } from "@hyperwrite/autocomplete";
import {
  PromptInput,
  type PromptInputAutocompleteConfig,
} from "@/components/prompt-input";
import {
  createResilientAutocompleteClient,
  resetAllAutocompleteSessions,
  resetAutocompleteDisabledStateForTests,
  useChatAutocomplete,
} from "@/hooks/use-chat-autocomplete";
import {
  AUTOCOMPLETE_ADDITIONAL_CONTEXT_MAX_CHARS,
  AUTOCOMPLETE_SYSTEM_PROMPT_MAX_CHARS,
  buildAutocompleteAdditionalContext,
  CAMELAI_AUTOCOMPLETE_SYSTEM_PROMPT,
} from "@/lib/autocomplete-context";
import { buildAutocompleteMessages } from "@/lib/autocomplete-messages";
import type { AtMentionEntity, Message } from "@/types";

vi.mock("@/hooks/use-voice-recording", () => ({
  useVoiceRecording: () => ({
    state: "idle",
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
    cancelRecording: vi.fn(),
    isSupported: false,
    analyser: null,
    recordingStartTime: null,
  }),
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
});

beforeEach(() => {
  resetAutocompleteDisabledStateForTests();
});

afterEach(() => {
  resetAutocompleteDisabledStateForTests();
});

function ControlledAutocompleteComposer({
  getSuggestions,
  getAvailability,
  contextKey = "user-1:org-1:ws-1:thread-1",
  enabled = true,
  messages = [],
  systemPrompt,
  additionalContext,
  onSubmit = vi.fn(),
  mentionables,
}: {
  getSuggestions: CompletionProvider;
  getAvailability?: PromptInputAutocompleteConfig["getAvailability"];
  contextKey?: string;
  enabled?: boolean;
  messages?: PromptInputAutocompleteConfig["messages"];
  systemPrompt?: string;
  additionalContext?: string;
  onSubmit?: () => void;
  mentionables?: AtMentionEntity[];
}) {
  const [value, setValue] = useState("");
  return (
    <PromptInput
      value={value}
      onChange={setValue}
      onSubmit={onSubmit}
      enableVoiceRecording={false}
      mentionables={mentionables}
      autocomplete={{
        enabled,
        contextKey,
        messages,
        systemPrompt,
        additionalContext,
        getSuggestions,
        getAvailability,
      }}
    />
  );
}

describe("buildAutocompleteMessages", () => {
  it("extracts completed user and assistant text turns only", () => {
    const transcript: Message[] = [
      {
        id: "m-1",
        thread_id: "t-1",
        role: "user",
        content: "Summarize Q4 revenue by region",
        created_at: 1,
      },
      {
        id: "m-2",
        thread_id: "t-1",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "internal reasoning" },
          { type: "tool_use", id: "tu-1", name: "sql", input: {} },
          { type: "text", text: "North America led Q4 revenue." },
        ],
        created_at: 2,
      },
      {
        id: "m-3",
        thread_id: "t-1",
        role: "user",
        content: "skill sheet",
        created_at: 3,
        isMeta: true,
      },
      {
        id: "m-4",
        thread_id: "t-1",
        role: "assistant",
        content: "compacted recap",
        created_at: 4,
        isCompactSummary: true,
      },
      {
        id: "m-5",
        thread_id: "t-1",
        role: "assistant",
        content: "Still streaming...",
        created_at: 5,
        isStreaming: true,
      },
    ];

    expect(buildAutocompleteMessages(transcript)).toEqual([
      { role: "user", content: "Summarize Q4 revenue by region" },
      { role: "assistant", content: "North America led Q4 revenue." },
    ]);
  });

  it("caps recent completed turns to 12 and omits empty turns", () => {
    const transcript: Message[] = [
      {
        id: "empty-1",
        thread_id: "t-1",
        role: "user",
        content: "   ",
        created_at: 0,
      },
      ...Array.from({ length: 15 }, (_, index) => ({
        id: `m-${index + 1}`,
        thread_id: "t-1",
        role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        content: `Turn ${index + 1}`,
        created_at: index + 1,
      })),
    ];

    const result = buildAutocompleteMessages(transcript);
    expect(result).toHaveLength(12);
    expect(result[0]?.content).toBe("Turn 4");
    expect(result[11]?.content).toBe("Turn 15");
  });
});

describe("buildAutocompleteAdditionalContext", () => {
  it("keeps product systemPrompt short, valid, and camelAI-focused", () => {
    expect(CAMELAI_AUTOCOMPLETE_SYSTEM_PROMPT.length).toBeLessThanOrEqual(
      AUTOCOMPLETE_SYSTEM_PROMPT_MAX_CHARS,
    );
    expect(CAMELAI_AUTOCOMPLETE_SYSTEM_PROMPT).toContain("camelAI");
    expect(CAMELAI_AUTOCOMPLETE_SYSTEM_PROMPT).toContain("Stripe");
    expect(CAMELAI_AUTOCOMPLETE_SYSTEM_PROMPT).not.toMatch(/[\uD800-\uDFFF]/u);
  });

  it("includes workspace, group, connected integrations, and projects within length bounds", () => {
    const context = buildAutocompleteAdditionalContext({
      workspaceName: "Revenue Ops",
      groupName: "Q4 Dashboards",
      connections: [
        { name: "Billing", integration_type: "stripe" },
        { name: "Billing", integration_type: "stripe" },
        { name: "Postgres", integration_type: "postgres" },
      ],
      projects: [{ name: "MRR Tracker" }, { name: "MRR Tracker" }],
    });

    expect(context).toContain("Workspace: Revenue Ops");
    expect(context).toContain("Chat group: Q4 Dashboards");
    expect(context).toContain("Connected integrations: Billing (stripe), Postgres");
    expect(context).toContain("Existing projects: MRR Tracker");
    expect(Array.from(context).length).toBeLessThanOrEqual(
      AUTOCOMPLETE_ADDITIONAL_CONTEXT_MAX_CHARS,
    );
  });

  it("falls back to supported integrations when workspace has none and strips unpaired surrogates", () => {
    const hugeList = Array.from({ length: 30 }, (_, index) => ({
      name: `Integration ${index} ${"x".repeat(80)}\uD800`,
      integration_type: "postgres",
    }));

    const emptyContext = buildAutocompleteAdditionalContext({
      workspaceName: "Default\uD800 Workspace",
      connections: [],
      projects: [],
    });
    expect(emptyContext).toContain("Workspace: Default Workspace");
    expect(emptyContext).toContain(
      "Supported integrations: Stripe, Slack, Postgres, GitHub, Notion",
    );
    expect(emptyContext).not.toMatch(/[\uD800-\uDFFF]/u);

    const bounded = buildAutocompleteAdditionalContext({
      workspaceName: "Big Workspace",
      connections: hugeList,
      projects: Array.from({ length: 20 }, (_, i) => ({
        name: `Project ${i} ${"y".repeat(80)}`,
      })),
    });
    expect(Array.from(bounded).length).toBeLessThanOrEqual(
      AUTOCOMPLETE_ADDITIONAL_CONTEXT_MAX_CHARS,
    );
    expect(bounded).not.toMatch(/[\uD800-\uDFFF]/u);
  });
});

describe("PromptInput autocomplete integration", () => {
  it("renders inline gray suggestion and accepts one word on Tab while preserving Enter send", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const getSuggestions: CompletionProvider = vi.fn(async (req) => {
      if (req.prefix === "Hello ") {
        return [{ id: "s1", text: "world from camelAI" }];
      }
      return [];
    });

    const { container } = render(
      <ControlledAutocompleteComposer
        getSuggestions={getSuggestions}
        onSubmit={onSubmit}
      />,
    );

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await user.type(textarea, "Hello ");

    await waitFor(() => {
      const ghost = container.querySelector("[data-typeahead-suggestion]");
      expect(ghost?.textContent).toBe("world from camelAI");
    });

    // Tab accepts one word only (including trailing word separator, leaving remaining suggestion).
    await user.keyboard("{Tab}");
    expect(textarea.value).toBe("Hello world ");
    expect(
      container.querySelector("[data-typeahead-suggestion]")?.textContent,
    ).toBe("from camelAI");

    // Enter still submits via the existing composer handler.
    await user.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("forwards systemPrompt, additionalContext, completed messages, and per-thread contextKey to getSuggestions", async () => {
    const user = userEvent.setup();
    const seenRequests: Array<{
      contextKey: string;
      systemPrompt?: string;
      additionalContext?: string;
      messages: ReadonlyArray<{ role: string; content: string }>;
    }> = [];
    const getSuggestions: CompletionProvider = vi.fn(async (req) => {
      seenRequests.push({
        contextKey: req.contextKey,
        systemPrompt: req.systemPrompt,
        additionalContext: req.additionalContext,
        messages: req.messages,
      });
      return [{ id: "s-ctx", text: "revenue dashboard" }];
    });

    render(
      <ControlledAutocompleteComposer
        contextKey="user-1:org-1:ws-1:thread-42"
        messages={[
          { role: "user", content: "I want to build a Stripe dashboard" },
          { role: "assistant", content: "Sure, let's connect Stripe." },
        ]}
        systemPrompt={CAMELAI_AUTOCOMPLETE_SYSTEM_PROMPT}
        additionalContext="Workspace: Revenue Ops"
        getSuggestions={getSuggestions}
      />,
    );

    const textarea = screen.getByRole("textbox");
    await user.click(textarea);
    await user.type(textarea, "Build ");

    await waitFor(() => {
      expect(seenRequests.length).toBeGreaterThan(0);
    });

    const lastReq = seenRequests[seenRequests.length - 1]!;
    expect(lastReq.contextKey).toBe("user-1:org-1:ws-1:thread-42");
    expect(lastReq.systemPrompt).toBe(CAMELAI_AUTOCOMPLETE_SYSTEM_PROMPT);
    expect(lastReq.additionalContext).toBe("Workspace: Revenue Ops");
    expect(lastReq.messages).toEqual([
      { role: "user", content: "I want to build a Stripe dashboard" },
      { role: "assistant", content: "Sure, let's connect Stripe." },
    ]);
  });

  it("clears stale suggestions when switching conversation/user contextKey", async () => {
    const user = userEvent.setup();
    const getSuggestions: CompletionProvider = vi.fn(async (req) => {
      if (req.contextKey === "user-1:org-1:ws-1:thread-1" && req.prefix === "Hello ") {
        return [{ id: "s1", text: "from thread one" }];
      }
      return [];
    });

    const { container, rerender } = render(
      <ControlledAutocompleteComposer
        contextKey="user-1:org-1:ws-1:thread-1"
        getSuggestions={getSuggestions}
      />,
    );

    const textarea = screen.getByRole("textbox");
    await user.click(textarea);
    await user.type(textarea, "Hello ");

    await waitFor(() => {
      expect(
        container.querySelector("[data-typeahead-suggestion]")?.textContent,
      ).toBe("from thread one");
    });

    rerender(
      <ControlledAutocompleteComposer
        contextKey="user-2:org-2:ws-2:thread-2"
        getSuggestions={getSuggestions}
      />,
    );

    await waitFor(() => {
      expect(
        container.querySelector("[data-typeahead-suggestion]")?.textContent ?? "",
      ).toBe("");
    });
  });

  it("keeps typing and sending functional through timeout, 429, and empty-result responses", async () => {
    const user = userEvent.setup();
    const cases: Array<{ name: string; provider: CompletionProvider }> = [
      {
        name: "timeout",
        provider: vi.fn(async () => {
          throw new AutocompleteError("timeout");
        }),
      },
      {
        name: "429 rate limit",
        provider: vi.fn(async () => {
          throw new AutocompleteError("rate_limited", 429, 2_000);
        }),
      },
      {
        name: "empty results",
        provider: vi.fn(async () => []),
      },
    ];

    for (const testCase of cases) {
      const onSubmit = vi.fn();
      const { unmount } = render(
        <ControlledAutocompleteComposer
          getSuggestions={testCase.provider}
          onSubmit={onSubmit}
        />,
      );

      const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
      await user.click(textarea);
      await user.type(textarea, "Hello there");
      expect(textarea.value).toBe("Hello there");

      await user.keyboard("{Enter}");
      expect(onSubmit).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it("pauses autocomplete while the @-mention menu is open so Tab selects the mention", async () => {
    const user = userEvent.setup();
    const getSuggestions: CompletionProvider = vi.fn(async () => [
      { id: "s1", text: "should not appear" },
    ]);
    const mentionables: AtMentionEntity[] = [
      {
        kind: "project",
        id: "proj-1",
        name: "Alpha Site",
        description: "Site",
        created_at: 1,
        updated_at: 1,
      },
    ];

    render(
      <ControlledAutocompleteComposer
        getSuggestions={getSuggestions}
        mentionables={mentionables}
      />,
    );

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await user.type(textarea, "@al");

    expect(await screen.findByText("Alpha Site")).toBeInTheDocument();
    await user.keyboard("{Tab}");
    expect(textarea.value).toBe("@alpha_site ");
  });

  it("survives React StrictMode cleanup via resetSession and resets on logout", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url === "/api/autocomplete-session") {
          return Response.json({
            token: "tok-strictmode",
            expires_at: Math.floor(Date.now() / 1000) + 600,
            expires_in: 600,
          });
        }
        return Response.json({ suggestions: [] });
      });

    function StrictModeHarness() {
      const client = useChatAutocomplete({ userId: "user-1", enabled: true });
      return <div data-testid="has-client">{client ? "yes" : "no"}</div>;
    }

    const { unmount } = render(
      <StrictMode>
        <StrictModeHarness />
      </StrictMode>,
    );

    expect(screen.getByTestId("has-client").textContent).toBe("yes");
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/autocomplete-session",
        expect.objectContaining({
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
        }),
      );
    });

    // Explicit logout reset should not throw or permanently dispose active client.
    expect(() => resetAllAutocompleteSessions()).not.toThrow();
    unmount();
    fetchSpy.mockRestore();
  });

  it("latches disabled state on 200 { enabled: false } with no retries, no console spam, and working composer", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let sessionCalls = 0;
    let autocompleteApiCalls = 0;

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url === "/api/autocomplete-session") {
          sessionCalls += 1;
          return Response.json({ enabled: false }, { status: 200 });
        }
        autocompleteApiCalls += 1;
        return Response.json({ candidates: [] });
      });

    function OptionalComposerHarness() {
      const [value, setValue] = useState("");
      const client = useChatAutocomplete({ userId: "user-1", enabled: true });
      return (
        <>
          <div data-testid="client-state">{client ? "active" : "disabled"}</div>
          <PromptInput
            value={value}
            onChange={setValue}
            onSubmit={onSubmit}
            enableVoiceRecording={false}
            autocomplete={
              client
                ? {
                    enabled: true,
                    contextKey: "user-1:org-1:ws-1:new",
                    messages: [],
                    getSuggestions: client.getSuggestions,
                    getAvailability: client.getAvailability,
                  }
                : null
            }
          />
        </>
      );
    }

    const { unmount } = render(<OptionalComposerHarness />);

    await waitFor(() => {
      expect(screen.getByTestId("client-state").textContent).toBe("disabled");
    });

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await user.type(textarea, "Build me a dashboard ");
    expect(textarea.value).toBe("Build me a dashboard ");
    await user.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // Remounting another composer on the same page should stay disabled with zero extra calls.
    unmount();
    const { unmount: unmountSecond } = render(<OptionalComposerHarness />);
    expect(screen.getByTestId("client-state").textContent).toBe("disabled");
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(sessionCalls).toBe(1);
    expect(autocompleteApiCalls).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();

    unmountSecond();
    fetchSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("silently handles session and autocomplete.dev failures with exponential backoff and keeps typing/sending working", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    let currentTime = 1_000_000;
    let sessionCalls = 0;
    let upstreamCalls = 0;
    let failUpstream = true;

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/autocomplete-session") {
        sessionCalls += 1;
        return Response.json({
          token: "tok-backoff",
          expires_at: Math.floor(Date.now() / 1000) + 600,
          expires_in: 600,
        });
      }
      upstreamCalls += 1;
      if (failUpstream) {
        return new Response("upstream unavailable", { status: 503 });
      }
      return Response.json({
        request_id: "00000000-0000-4000-8000-000000000001",
        candidates: [],
      });
    }) as unknown as typeof fetch;

    const client = createResilientAutocompleteClient({
      fetchImpl: mockFetch,
      nowMs: () => currentTime,
    });

    const controller = new AbortController();
    const baseReq = {
      requestId: "00000000-0000-4000-8000-000000000001",
      prefix: "Build ",
      contextKey: "user-1:thread-1",
      messages: [],
      allowPartial: false,
      signal: controller.signal,
    };

    // First failure triggers 15s backoff and returns [] silently.
    await expect(client.getSuggestions(baseReq)).resolves.toEqual([]);
    expect(sessionCalls).toBe(1);
    expect(upstreamCalls).toBe(1);

    // Subsequent keystrokes within backoff make zero network calls.
    currentTime += 5_000;
    await expect(
      client.getSuggestions({ ...baseReq, prefix: "Build me " }),
    ).resolves.toEqual([]);
    await expect(
      client.getSuggestions({ ...baseReq, prefix: "Build me a " }),
    ).resolves.toEqual([]);
    expect(upstreamCalls).toBe(1);

    // After 15s backoff elapses, one retry runs and backs off 30s on second failure.
    currentTime += 11_000;
    await expect(
      client.getSuggestions({ ...baseReq, prefix: "Build me a dashboard " }),
    ).resolves.toEqual([]);
    expect(upstreamCalls).toBe(2);

    currentTime += 20_000;
    await expect(
      client.getSuggestions({ ...baseReq, prefix: "Build me a dashboard now " }),
    ).resolves.toEqual([]);
    expect(upstreamCalls).toBe(2);

    // Composer still allows typing and Enter submission without throwing.
    const { unmount } = render(
      <ControlledAutocompleteComposer
        getSuggestions={client.getSuggestions}
        getAvailability={client.getAvailability}
        onSubmit={onSubmit}
      />,
    );
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await user.type(textarea, "Still works cleanly ");
    expect(textarea.value).toBe("Still works cleanly ");
    await user.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledTimes(1);

    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();

    unmount();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("respects short Retry-After on 429 rate_limited without triggering 15s outage backoff", async () => {
    let currentTime = 2_000_000;
    let upstreamCalls = 0;

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/autocomplete-session") {
        return Response.json({
          token: "tok-rl",
          expires_at: Math.floor(Date.now() / 1000) + 600,
          expires_in: 600,
        });
      }
      upstreamCalls += 1;
      return new Response("too many concurrent requests", {
        status: 429,
        headers: { "Retry-After": "1" },
      });
    }) as unknown as typeof fetch;

    const client = createResilientAutocompleteClient({
      fetchImpl: mockFetch,
      nowMs: () => currentTime,
    });

    const controller = new AbortController();
    const baseReq = {
      requestId: "00000000-0000-4000-8000-000000000002",
      prefix: "Build ",
      contextKey: "user-1:thread-1",
      messages: [],
      allowPartial: false,
      signal: controller.signal,
    };

    // Single brief concurrency 429 (~1s) does not block the immediate next word.
    await expect(client.getSuggestions(baseReq)).resolves.toEqual([]);
    expect(upstreamCalls).toBe(1);

    await expect(
      client.getSuggestions({ ...baseReq, prefix: "Build me " }),
    ).resolves.toEqual([]);
    expect(upstreamCalls).toBe(2);

    // Consecutive 429s back off for Retry-After (1s, not 15s).
    currentTime += 500;
    await expect(
      client.getSuggestions({ ...baseReq, prefix: "Build me a " }),
    ).resolves.toEqual([]);
    expect(upstreamCalls).toBe(2);

    currentTime += 600;
    await expect(
      client.getSuggestions({ ...baseReq, prefix: "Build me a dashboard " }),
    ).resolves.toEqual([]);
    expect(upstreamCalls).toBe(3);
  });
});
