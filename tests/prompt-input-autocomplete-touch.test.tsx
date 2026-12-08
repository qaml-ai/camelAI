import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import type { CompletionProvider } from "@hyperwrite/autocomplete";
import { PromptInput } from "@/components/prompt-input";
import {
  AUTOCOMPLETE_COARSE_POINTER_QUERY,
  continueVisibleSuggestion,
  getSpaceAcceptText,
  isPointNearRects,
} from "@/lib/autocomplete-touch";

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

const TARGET = "Build me a dashboard for my Stripe revenue";

/** Deterministic provider: continues TARGET, otherwise a generic phrase. */
const targetProvider = (): CompletionProvider => vi.fn(async (req) => {
  if (TARGET.toLowerCase().startsWith(req.prefix.toLowerCase()) && req.prefix.length < TARGET.length) {
    return [{ id: `s-${req.prefix.length}`, text: TARGET.slice(req.prefix.length) }];
  }
  return [{ id: "generic", text: "and email me weekly" }];
});

let coarse = true;
const originalMatchMedia = window.matchMedia;

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
});

beforeEach(() => {
  coarse = true;
  window.matchMedia = ((query: string) => ({
    matches: query === AUTOCOMPLETE_COARSE_POINTER_QUERY ? coarse : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
});

function Composer({
  getSuggestions,
  onSubmit = vi.fn(),
  enabled = true,
}: {
  getSuggestions: CompletionProvider;
  onSubmit?: () => void;
  enabled?: boolean;
}) {
  const [value, setValue] = useState("");
  return (
    <PromptInput
      value={value}
      onChange={setValue}
      onSubmit={onSubmit}
      enableVoiceRecording={false}
      autocomplete={{ enabled, contextKey: "u:o:w:t", getSuggestions }}
    />
  );
}

const ghostText = (container: HTMLElement) =>
  container.querySelector("[data-typeahead-suggestion]")?.textContent ?? "";

async function typeToSuggestion(
  user: ReturnType<typeof userEvent.setup>,
  textarea: HTMLTextAreaElement,
  container: HTMLElement,
  text: string,
  expected: string,
) {
  await user.type(textarea, text);
  await waitFor(() => expect(ghostText(container)).toBe(expected));
}

describe("getSpaceAcceptText", () => {
  const base = { value: "Build me a das", selectionStart: 14, selectionEnd: 14 };

  it("completes the partial word and adds a space", () => {
    expect(getSpaceAcceptText({ ...base, suggestion: "hboard for my Stripe" })).toBe("hboard ");
  });

  it("completes a word that is the end of the suggestion", () => {
    expect(getSpaceAcceptText({ ...base, suggestion: "h" })).toBe("h ");
  });

  it("stops at punctuation and never inserts it", () => {
    expect(getSpaceAcceptText({ ...base, suggestion: "hboard, then more" })).toBe("hboard ");
    expect(getSpaceAcceptText({ ...base, suggestion: "hboard." })).toBe("hboard ");
  });

  it("types a plain space after an already-typed space", () => {
    expect(getSpaceAcceptText({
      value: "Build me a ",
      selectionStart: 11,
      selectionEnd: 11,
      suggestion: "dashboard for",
    })).toBeNull();
  });

  it("types a plain space when the caret is not at the end or text is selected", () => {
    expect(getSpaceAcceptText({ ...base, selectionStart: 5, selectionEnd: 5, suggestion: "hboard" })).toBeNull();
    expect(getSpaceAcceptText({ ...base, selectionStart: 10, selectionEnd: 14, suggestion: "hboard" })).toBeNull();
  });

  it("types a plain space with no suggestion", () => {
    expect(getSpaceAcceptText({ ...base, suggestion: "" })).toBeNull();
  });

  it("types a plain space when the suggestion does not continue the word", () => {
    expect(getSpaceAcceptText({ ...base, suggestion: " next words" })).toBeNull();
    expect(getSpaceAcceptText({ ...base, suggestion: ", then" })).toBeNull();
    expect(getSpaceAcceptText({ value: "", selectionStart: 0, selectionEnd: 0, suggestion: "Hi" })).toBeNull();
  });
});

describe("continueVisibleSuggestion", () => {
  const visible = { value: "Build me a ", suggestion: "dashboard for my Stripe", shownAt: 1_000 };

  it("continues a suggestion the user saw before composing the word", () => {
    expect(continueVisibleSuggestion(visible, "Build me a das", 2_000)).toBe("hboard for my Stripe");
    expect(continueVisibleSuggestion(visible, "Build me a DAS", 2_000)).toBe("hboard for my Stripe");
  });

  it("does not continue across a typed space, a diverging word, an edit or a stale suggestion", () => {
    expect(continueVisibleSuggestion(visible, "Build me a dashboard f", 2_000)).toBe("");
    expect(continueVisibleSuggestion(visible, "Build me a dog", 2_000)).toBe("");
    expect(continueVisibleSuggestion(visible, "Build me", 2_000)).toBe("");
    expect(continueVisibleSuggestion(visible, "Build me a das", 120_000)).toBe("");
    expect(continueVisibleSuggestion(null, "Build me a das", 2_000)).toBe("");
  });
});

describe("isPointNearRects", () => {
  it("hit tests with fingertip slop", () => {
    const rects = [{ left: 100, right: 200, top: 10, bottom: 30 }];
    expect(isPointNearRects(rects, 150, 20)).toBe(true);
    expect(isPointNearRects(rects, 96, 34)).toBe(true);
    expect(isPointNearRects(rects, 80, 20)).toBe(false);
    expect(isPointNearRects([], 150, 20)).toBe(false);
  });
});

describe("PromptInput autocomplete on touch devices", () => {
  it("space mid-word completes the word, adds a space and keeps the rest of the suggestion", async () => {
    const user = userEvent.setup();
    const { container } = render(<Composer getSuggestions={targetProvider()} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");
    await typeToSuggestion(user, textarea, container, "das", "hboard for my Stripe revenue");

    await user.keyboard(" ");
    expect(textarea.value).toBe("Build me a dashboard ");
    await waitFor(() => expect(ghostText(container)).toBe("for my Stripe revenue"));
  });

  it("space after an already-typed space types a plain space and inserts no words", async () => {
    const user = userEvent.setup();
    const { container } = render(<Composer getSuggestions={targetProvider()} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");

    await user.keyboard(" ");
    expect(textarea.value).toBe("Build me a  ");
  });

  it("space with the caret before the end types a plain space", async () => {
    const user = userEvent.setup();
    const { container } = render(<Composer getSuggestions={targetProvider()} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");
    await typeToSuggestion(user, textarea, container, "das", "hboard for my Stripe revenue");

    textarea.setSelectionRange(5, 5);
    await user.keyboard(" ");
    expect(textarea.value).toBe("Build  me a das");
  });

  it("space with no suggestion types a plain space", async () => {
    const user = userEvent.setup();
    render(<Composer getSuggestions={vi.fn(async () => [])} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await user.type(textarea, "Hello there you");
    expect(textarea.value).toBe("Hello there you");
  });

  it("Backspace right after a space-accept restores the typed text, then space is plain", async () => {
    const user = userEvent.setup();
    const { container } = render(<Composer getSuggestions={targetProvider()} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");
    await typeToSuggestion(user, textarea, container, "das", "hboard for my Stripe revenue");
    await user.keyboard(" ");
    expect(textarea.value).toBe("Build me a dashboard ");

    await user.keyboard("{Backspace}");
    expect(textarea.value).toBe("Build me a das");
    await waitFor(() => expect(ghostText(container)).toBe(""));

    await user.keyboard(" ");
    expect(textarea.value).toBe("Build me a das ");
  });

  it("Backspace after typing more than the acceptance deletes normally", async () => {
    const user = userEvent.setup();
    const { container } = render(<Composer getSuggestions={targetProvider()} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");
    await typeToSuggestion(user, textarea, container, "das", "hboard for my Stripe revenue");
    await user.keyboard(" ");
    expect(textarea.value).toBe("Build me a dashboard ");
    await user.keyboard("f");
    expect(textarea.value).toBe("Build me a dashboard f");
    await user.keyboard("{Backspace}");
    expect(textarea.value).toBe("Build me a dashboard ");
    await user.keyboard("{Backspace}");
    expect(textarea.value).toBe("Build me a dashboard");
  });

  it("tapping the gray suggestion accepts the whole remaining suggestion and keeps focus", async () => {
    const user = userEvent.setup();
    const { container } = render(<Composer getSuggestions={targetProvider()} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");

    const span = container.querySelector("[data-typeahead-suggestion]") as HTMLElement;
    span.getClientRects = () => [{ left: 100, right: 300, top: 10, bottom: 30 }] as unknown as DOMRectList;

    // A tap on the typed text is left alone.
    fireEvent.touchStart(textarea, { touches: [{ clientX: 20, clientY: 20 }] });
    expect(textarea.value).toBe("Build me a ");

    const accepted = !fireEvent.touchStart(textarea, { touches: [{ clientX: 150, clientY: 20 }] });
    expect(accepted).toBe(true); // default prevented: no caret move or blur
    expect(textarea.value).toBe("Build me a dashboard for my Stripe revenue");
    expect(document.activeElement).toBe(textarea);
  });

  it("shows the accept pill only while a suggestion is visible and accepts the whole suggestion", async () => {
    const user = userEvent.setup();
    const { container } = render(<Composer getSuggestions={targetProvider()} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");

    const pill = await screen.findByRole("button", { name: "Accept suggestion" });
    await user.click(pill);
    expect(textarea.value).toBe("Build me a dashboard for my Stripe revenue");
    expect(document.activeElement).toBe(textarea);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull());
  });

  it("does not show or request suggestions mid-composition, and completes the word when the IME commits 'word '", async () => {
    const user = userEvent.setup();
    const getSuggestions = targetProvider();
    const { container } = render(<Composer getSuggestions={getSuggestions} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");
    const callsBefore = vi.mocked(getSuggestions).mock.calls.length;

    fireEvent.compositionStart(textarea, { data: "" });
    fireEvent.change(textarea, { target: { value: "Build me a das" } });
    await waitFor(() => expect(textarea.value).toBe("Build me a das"));
    expect(ghostText(container)).toBe("");
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();

    // Android keyboards commit the word and the space as one composition.
    fireEvent.change(textarea, { target: { value: "Build me a das " } });
    textarea.setSelectionRange(15, 15);
    expect(vi.mocked(getSuggestions).mock.calls.length).toBe(callsBefore);
    fireEvent.compositionEnd(textarea, { data: "das " });

    await waitFor(() => expect(textarea.value).toBe("Build me a dashboard "));
    await waitFor(() => expect(ghostText(container)).toBe("for my Stripe revenue"));
  });

  it("clears stale suggestions when the keyboard replaces text (autocorrect)", async () => {
    const user = userEvent.setup();
    const { container } = render(<Composer getSuggestions={targetProvider()} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");
    await typeToSuggestion(user, textarea, container, "das", "hboard for my Stripe revenue");

    act(() => {
      textarea.setRangeText("dash", 11, 14, "end");
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: "dash" }));
    });
    expect(textarea.value).toBe("Build me a dash");
    await waitFor(() => expect(ghostText(container)).toBe(""));
    // Space now types a plain space instead of accepting a stale prediction.
    await user.keyboard(" ");
    expect(textarea.value).toBe("Build me a dash ");
  });

  it("stays fail-silent: provider failures never block typing, space or Enter send", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<Composer getSuggestions={vi.fn(async () => { throw new Error("down"); })} onSubmit={onSubmit} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await user.type(textarea, "Hello there friend");
    expect(textarea.value).toBe("Hello there friend");
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    await user.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
    consoleError.mockRestore();
    consoleWarn.mockRestore();
  });
});

describe("PromptInput autocomplete with a fine pointer (desktop)", () => {
  beforeEach(() => {
    coarse = false;
  });

  it("keeps Tab one-word, Right Arrow rest, plain space, no pill and desktop instructions", async () => {
    const user = userEvent.setup();
    const { container } = render(<Composer getSuggestions={targetProvider()} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    expect(container.querySelector("[data-typeahead-tab-hint]")).not.toBeNull();
    expect(container.textContent).toContain("Tab accepts one suggested word.");

    await user.keyboard("{Tab}");
    expect(textarea.value).toBe("Build me a dashboard ");
    await waitFor(() => expect(ghostText(container)).toBe("for my Stripe revenue"));
    await user.keyboard("{ArrowRight}");
    expect(textarea.value).toBe("Build me a dashboard for my Stripe revenue");
  });

  it("keeps space plain mid-word", async () => {
    const user = userEvent.setup();
    const { container } = render(<Composer getSuggestions={targetProvider()} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");
    await typeToSuggestion(user, textarea, container, "das", "hboard for my Stripe revenue");
    await user.keyboard(" ");
    expect(textarea.value).toBe("Build me a das ");
  });

  it("ignores touch taps on the suggestion area", async () => {
    const user = userEvent.setup();
    const { container } = render(<Composer getSuggestions={targetProvider()} />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    await user.click(textarea);
    await typeToSuggestion(user, textarea, container, "Build me a ", "dashboard for my Stripe revenue");
    const span = container.querySelector("[data-typeahead-suggestion]") as HTMLElement;
    span.getClientRects = () => [{ left: 100, right: 300, top: 10, bottom: 30 }] as unknown as DOMRectList;
    fireEvent.touchStart(textarea, { touches: [{ clientX: 150, clientY: 20 }] });
    expect(textarea.value).toBe("Build me a ");
  });
});
