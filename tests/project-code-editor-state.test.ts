import { createElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { CodeEditor } from "@/components/project-code/code-editor";
import { describe, expect, it, vi } from "vitest";
import { codeFileReducer as reduce, initialCodeFileState, type CodeTextFile } from "@/lib/project-code";

const file: CodeTextFile = {
  kind: "text",
  path: "/a",
  content: "old",
  version: "1",
  size: 3,
  modifiedAt: "today",
};
const latest = { ...file, version: "2", content: "newer" };
const open = reduce(initialCodeFileState, { type: "open", path: "/a" });
const ready = reduce(open, { type: "load_success", file });
const dirty = reduce(ready, { type: "edit", text: "mine" });
const saved = { type: "save_success", version: "3", size: 4, modifiedAt: "tomorrow" } as const;

it("reports only blocked editing attempts in the real CodeMirror editor", async () => {
  const onBlockedEdit = vi.fn();
  const props = { path: "/a.txt", value: "original", readOnly: true, onChange: vi.fn(), onSave: vi.fn() };
  const view = render(createElement(CodeEditor, { ...props, onBlockedEdit }));
  const editor = await screen.findByRole("textbox", { name: "Code editor for a.txt" });
  expect(editor).toHaveAttribute("contenteditable", "true");
  expect(editor).toHaveAttribute("aria-readonly", "true");
  for (const key of ["a", " ", "Backspace", "Delete", "Enter"]) fireEvent.keyDown(editor, { key });
  fireEvent.paste(editor);
  fireEvent.cut(editor);
  fireEvent.drop(editor);
  expect(onBlockedEdit).toHaveBeenCalledTimes(8);
  const mobileEdits = ["insertText", "insertCompositionText", "insertFromPaste", "insertLineBreak", "insertParagraph",
    "insertReplacementText", "deleteContentBackward", "deleteContentForward", "deleteWordBackward"];
  for (const inputType of mobileEdits) {
    const event = new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true });
    fireEvent(editor, event);
    expect(event.defaultPrevented).toBe(true);
  }
  expect(onBlockedEdit).toHaveBeenCalledTimes(8 + mobileEdits.length);
  const nonEdit = new InputEvent("beforeinput", { inputType: "formatBold", bubbles: true, cancelable: true });
  fireEvent(editor, nonEdit);
  expect(nonEdit.defaultPrevented).toBe(false);
  for (const key of ["ArrowRight", "Home", "End", "PageDown", "PageUp", "Tab"]) fireEvent.keyDown(editor, { key });
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    for (const key of ["c", "a", "f", "s", "Backspace"]) fireEvent.keyDown(editor, { key, ...modifiers });
  }
  expect(onBlockedEdit).toHaveBeenCalledTimes(8 + mobileEdits.length);
  expect(props.onChange).not.toHaveBeenCalled();
  expect(editor).toHaveTextContent("original");
  view.rerender(createElement(CodeEditor, props));
  expect(editor).toHaveAttribute("contenteditable", "false");
});

it("listens to EditContext textupdate only while the editor is mounted and blocked", async () => {
  const context = new EventTarget();
  const onBlockedEdit = vi.fn();
  const props = { path: "/a.txt", value: "original", readOnly: true, onChange: vi.fn(), onSave: vi.fn() };
  const view = render(createElement(CodeEditor, props));
  const editor = await screen.findByRole("textbox", { name: "Code editor for a.txt" });
  Object.defineProperty(editor, "editContext", { value: context });
  const update = () => context.dispatchEvent(new Event("textupdate"));
  view.rerender(createElement(CodeEditor, { ...props, onBlockedEdit }));
  update();
  expect(onBlockedEdit).toHaveBeenCalledTimes(1);
  view.rerender(createElement(CodeEditor, { ...props, readOnly: false, onBlockedEdit }));
  update();
  expect(onBlockedEdit).toHaveBeenCalledTimes(1);
  view.rerender(createElement(CodeEditor, { ...props, onBlockedEdit }));
  update();
  expect(onBlockedEdit).toHaveBeenCalledTimes(2);
  view.unmount();
  update();
  expect(onBlockedEdit).toHaveBeenCalledTimes(2);
  expect(props.onChange).not.toHaveBeenCalled();
});

describe("code file reducer", () => {
  it("opens files and distinguishes errors, missing files and non-text files", () => {
    expect(open).toMatchObject({ path: "/a", status: "loading" });
    expect(ready).toMatchObject({ file, baseVersion: "1", draft: "old", dirty: false });
    expect(reduce(open, { type: "load_error", message: "Offline" })).toMatchObject({
      status: "error",
      error: "Offline",
    });
    expect(reduce(open, { type: "not_found" })).toMatchObject({ status: "error", error: null, path: "/a" });
    expect(reduce(dirty, { type: "open", path: "/b" })).toMatchObject({
      file: null,
      dirty: false,
      baseVersion: null,
    });
    expect(reduce(open, { type: "load_success", file: { ...file, kind: "binary" } })).toMatchObject({
      status: "ready",
      draft: "",
      dirty: false,
      baseVersion: null,
    });
  });
  it.each(["1", "older"])("restores a draft based on %s without silently rebasing it", (baseVersion) => {
    const state = reduce(open, { type: "load_success", file, draft: { content: "mine", baseVersion } });
    expect(state).toMatchObject({
      restoredDraft: true,
      dirty: true,
      draft: "mine",
      baseVersion,
      problem: baseVersion === "1" ? null : { kind: "conflict", currentVersion: "1" },
    });
    expect(reduce(state, { type: "dismiss_restored" })).toMatchObject({ restoredDraft: false, dirty: true });
    expect(reduce(state, { type: "discard" })).toEqual(ready);
  });
  it("compares a conflict, rebases explicitly and saves", () => {
    const saving = reduce(dirty, { type: "save_start" });
    expect(saving.saving).toBe(true);
    const conflict = reduce(saving, { type: "save_conflict", currentVersion: "2" });
    expect(conflict).toMatchObject({
      saving: false,
      dirty: true,
      draft: "mine",
      baseVersion: "1",
      problem: { kind: "conflict", currentVersion: "2" },
    });
    const comparing = reduce(conflict, { type: "compare_open", latest });
    expect(comparing.comparing?.latest).toBe(latest);
    expect(reduce(comparing, { type: "compare_close" })).toEqual(conflict);
    const rebased = reduce(comparing, { type: "keep_mine_rebase", latestVersion: latest.version });
    expect(reduce(conflict, { type: "keep_mine_rebase", latestVersion: latest.version, latest })).toEqual(rebased);
    expect(rebased).toMatchObject({
      file: latest,
      baseContent: latest.content,
      baseVersion: "2",
      draft: "mine",
      dirty: true,
      comparing: null,
      problem: null,
    });
    const result = reduce(reduce(rebased, { type: "save_start" }), saved);
    expect(result).toMatchObject({
      baseContent: "mine",
      baseVersion: "3",
      draft: "mine",
      dirty: false,
      justSaved: true,
      saving: false,
      file: { content: "mine", version: "3", size: 4, modifiedAt: "tomorrow" },
    });
    expect(reduce(result, { type: "edit", text: "more" })).toMatchObject({ dirty: true, justSaved: false });
    expect(reduce(result, { type: "saved_label_expired" }).justSaved).toBe(false);
  });
  it("retains edits typed while the save is in flight", () => {
    const changed = reduce(reduce(dirty, { type: "save_start" }), { type: "edit", text: "mine plus more" });
    expect(reduce(changed, saved)).toMatchObject({
      baseContent: "mine",
      baseVersion: "3",
      draft: "mine plus more",
      dirty: true,
      justSaved: false,
    });
  });
  it("uses latest and discards conflicts", () => {
    const conflict = reduce(dirty, { type: "save_conflict", currentVersion: "2" });
    expect(reduce(conflict, { type: "use_latest", file: latest })).toMatchObject({
      baseContent: "newer",
      draft: "newer",
      baseVersion: "2",
      dirty: false,
      problem: null,
    });
    expect(reduce(conflict, { type: "discard" })).toEqual(ready);
    expect(reduce(dirty, { type: "edit", text: "old" }).dirty).toBe(false);
  });
  it("drops a draft back to the latest saved file read during a conflict", () => {
    const conflict = reduce(dirty, { type: "refreshed", file: latest });
    const cleared = reduce(conflict, { type: "drafts_cleared", latest });
    expect(cleared).toEqual(reduce(open, { type: "load_success", file: latest }));
    expect(reduce(open, { type: "drafts_cleared", latest: null })).toBe(open);
  });
  it("preserves edits on deletion and save errors", () => {
    const saving = reduce(dirty, { type: "save_start" });
    expect(reduce(saving, { type: "save_deleted" })).toMatchObject({
      dirty: true,
      draft: "mine",
      saving: false,
      problem: { kind: "deleted" },
    });
    for (const retryable of [true, false]) {
      expect(reduce(saving, { type: "save_error", message: "Oops", retryable })).toMatchObject({
        dirty: true,
        saving: false,
        problem: { kind: "save_error", message: "Oops", retryable },
      });
    }
  });
  it("refreshes only changed versions and protects dirty drafts, including when a file becomes binary", () => {
    expect(reduce(ready, { type: "refreshed", file: { ...file, content: "ignored" } })).toBe(ready);
    expect(reduce(ready, { type: "refreshed", file: latest })).toMatchObject({
      baseVersion: "2",
      draft: "newer",
      dirty: false,
      justUpdated: true,
    });
    expect(reduce(dirty, { type: "refreshed", file })).toBe(dirty);
    const refreshed = reduce(ready, { type: "refreshed", file: latest });
    expect(reduce(refreshed, { type: "updated_label_expired" })).toEqual({ ...refreshed, justUpdated: false });
    expect(reduce(refreshed, { type: "refreshed", file: latest })).toBe(refreshed);
    for (const next of [latest, { ...file, kind: "binary" as const }]) {
      expect(reduce(dirty, { type: "refreshed", file: next })).toMatchObject({
        draft: "mine",
        baseVersion: "1",
        dirty: true,
        problem: { kind: "conflict" },
        justUpdated: false,
      });
    }
  });
});
