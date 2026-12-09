import { describe, expect, it } from "vitest";
import { buildUserCodeEditNotice, parseProjectCodePath } from "../workers/main/src/project-code-access";

describe("user code edit notice", () => {
  it("groups paths in first-seen order and uses the runtime notice format", () => {
    expect(buildUserCodeEditNotice([
      { projectName: "my-app", path: "/src/App.tsx" },
      { projectName: "other-project", path: "/README.md" },
      { projectName: "my-app", path: "/src/index.css" },
    ])).toBe("<camelai system message>Since your last turn, the user edited these project files themselves in the Code view: my-app: src/App.tsx, src/index.css; other-project: README.md. Your earlier view of them is out of date: read a file again before changing it, and prefer edit over rewriting it from memory.</camelai system message>");
  });
  it("counts omitted paths across projects", () => {
    const edits = Array.from({ length: 23 }, (_, i) => ({ projectName: "p" + i, path: "/a" }));
    const notice = buildUserCodeEditNotice(edits);
    expect(notice).toContain("p19: a, and 3 more.");
    expect(notice).not.toContain("p20");
    expect(buildUserCodeEditNotice(edits.slice(0, 20))).not.toContain(" more");
    expect(buildUserCodeEditNotice([])).toBe("");
  });
});

describe("parseProjectCodePath", () => {
  it("normalizes harmless segments and bounds both input and output length", () => {
    expect(parseProjectCodePath(" src//./App.tsx ")).toBe("/src/App.tsx");
    for (const raw of [null, "", " /./", "\u007f", "../x", " /.. ", "x".repeat(1024)]) {
      expect(parseProjectCodePath(raw)).toBeNull();
    }
    expect(parseProjectCodePath("x".repeat(1023))).toHaveLength(1024);
  });
});
