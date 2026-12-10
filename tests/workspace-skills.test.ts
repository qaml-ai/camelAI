import { describe, expect, it } from "vitest";
import {
  normalizeWorkspaceMarkdown, normalizeWorkspaceSkillInput, parseSkillInvocation, shouldShowWorkspaceGuidanceCounter, toWorkspaceSkillNameInput,
  validateWorkspaceSkillInput, workspaceInstructionsError, workspaceSkillNameError,
  WORKSPACE_GUIDANCE_MESSAGES as messages, WORKSPACE_INSTRUCTIONS_MAX_CHARS, WORKSPACE_SKILL_NAME_MAX_CHARS,
  WORKSPACE_SKILL_DESCRIPTION_MAX_CHARS, WORKSPACE_SKILL_BODY_MAX_CHARS,
} from "../src/lib/workspace-skills";

describe("workspace skill inputs", () => {
  it("normalizes markdown and descriptions without silently rewriting a submitted name", () => {
    expect(normalizeWorkspaceMarkdown("  # A\r\n\rB \n")).toBe("# A\n\nB");
    expect(toWorkspaceSkillNameInput("Monday_Report")).toBe("monday-report");
    expect(normalizeWorkspaceSkillInput({ name: " Monday_Report ", description: " A\n  B\tC ", body: "  # X\rY " }))
      .toEqual({ name: "Monday_Report", description: "A B C", body: "# X\nY" });
    expect(normalizeWorkspaceSkillInput({ name: 1, body: null })).toEqual({ name: "", description: "", body: "" });
  });

  it("validates slugs, reserved commands and all field limits", () => {
    const input = { name: "weekly-report", description: "x".repeat(WORKSPACE_SKILL_DESCRIPTION_MAX_CHARS), body: "y".repeat(WORKSPACE_SKILL_BODY_MAX_CHARS) };
    expect(validateWorkspaceSkillInput(input)).toEqual({});
    expect(validateWorkspaceSkillInput({ name: "", description: "", body: "" })).toEqual({
      name: messages.nameRequired, description: messages.descriptionRequired, body: messages.bodyRequired,
    });
    for (const name of ["Weekly", "x--y", "-x", "x-", "x/y"]) expect(workspaceSkillNameError(name)).toBe(messages.namePattern);
    expect(workspaceSkillNameError("compact")).toBe(messages.nameCommand("compact"));
    const length = WORKSPACE_SKILL_NAME_MAX_CHARS;
    expect(workspaceSkillNameError("x".repeat(length))).toBeNull();
    expect(validateWorkspaceSkillInput({ name: "x".repeat(length + 1), description: input.description + "x", body: input.body + "y" })).toEqual({
      name: messages.nameTooLong, description: messages.descriptionTooLong, body: messages.bodyTooLong(input.body.length + 1),
    });
    expect(workspaceInstructionsError("x".repeat(WORKSPACE_INSTRUCTIONS_MAX_CHARS))).toBeNull();
    expect(workspaceInstructionsError("x".repeat(WORKSPACE_INSTRUCTIONS_MAX_CHARS + 1)))
      .toBe(messages.instructionsTooLong(WORKSPACE_INSTRUCTIONS_MAX_CHARS + 1));
  });
});

describe("parseSkillInvocation", () => {
  it.each([
    ["/weekly-report", ""], ["/weekly-report  rest", "rest"], [" \t/weekly-report\n a b ", "a b"],
  ])("parses %j", (text, rest) => expect(parseSkillInvocation(text)).toEqual({ name: "weekly-report", rest }));
  it.each(["/Weekly", "/a/b", "path/like", "start /weekly-report", "/" + "a".repeat(WORKSPACE_SKILL_NAME_MAX_CHARS + 1)])(
    "ignores %j", text => expect(parseSkillInvocation(text)).toBeNull(),
  );
});

describe("shouldShowWorkspaceGuidanceCounter", () => {
  it.each([
    [WORKSPACE_INSTRUCTIONS_MAX_CHARS, 6_400],
    [WORKSPACE_SKILL_DESCRIPTION_MAX_CHARS, 160],
    [WORKSPACE_SKILL_BODY_MAX_CHARS, 24_000],
  ])("shows the counter for a limit of %i starting at %i characters", (limit, threshold) => {
    expect(shouldShowWorkspaceGuidanceCounter(0, limit)).toBe(false);
    expect(shouldShowWorkspaceGuidanceCounter(threshold - 1, limit)).toBe(false);
    expect(shouldShowWorkspaceGuidanceCounter(threshold, limit)).toBe(true);
    expect(shouldShowWorkspaceGuidanceCounter(limit, limit)).toBe(true);
    expect(shouldShowWorkspaceGuidanceCounter(limit + 1, limit)).toBe(true);
  });
});
