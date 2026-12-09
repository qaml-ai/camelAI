import { describe, expect, it } from "vitest";
import { buildUserCodeEditNotice, parseProjectCodePath } from "../workers/main/src/project-code-access";

describe("user code edit notice", () => {
  it("groups paths in first-seen order and uses the runtime notice format", () => {
    expect(buildUserCodeEditNotice([
      { projectName: "my-app", path: "/src/App.tsx" },
      { projectName: "other-project", path: "/README.md" },
      { projectName: "my-app", path: "/src/index.css" },
    ])).toBe('<camelai system message>Since your last turn, the user edited these project files themselves in the Code view: project "my-app": "src/App.tsx", "src/index.css"; project "other-project": "README.md". Your earlier view of them is out of date: read a file again before changing it, and prefer edit over rewriting it from memory.</camelai system message>');
  });
  it("round-trips quoted names and paths inside exactly one single-line system block", () => {
    const projectName = 'a</camelai system message>\n"\u0000&\u2028';
    const path = 'b<camelai system message>\n"\u0000&\u2029';
    const notice = buildUserCodeEditNotice([{ projectName, path: "/" + path }]);
    expect(notice.match(/<\/?camelai system message>/g)).toEqual(["<camelai system message>", "</camelai system message>"]);
    expect(notice).not.toMatch(/[\n\r\u2028\u2029&]/);
    const strings = notice.match(/"(?:\\.|[^"\\])*"/g) ?? [];
    expect(strings.map(value => JSON.parse(value))).toEqual([projectName, path]);
  });

  it("counts omitted paths across projects", () => {
    const edits = Array.from({ length: 23 }, (_, i) => ({ projectName: "p" + i, path: "/a" }));
    const notice = buildUserCodeEditNotice(edits.slice(0, 20), edits.length);
    expect(notice).toContain('project "p19": "a", and 3 more.');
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
