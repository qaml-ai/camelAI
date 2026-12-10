import { describe, expect, it } from "vitest";
import {
  ancestorDirs,
  appProjectUrl,
  buildCodeTree,
  buildDeployRequestMessage,
  codeArchiveUrl,
  codeFileUrl,
  codeLanguageForPath,
  codeRawFileUrl,
  codeTreeUrl,
  displayCodePath,
  previewCodePath,
  detectLineSeparator,
  filterCodeTree,
  formatCodeBytes,
  mergeDeployRequestIntoDraft,
  pickDefaultCodeFile,
  type CodeTreeEntry,
} from "@/lib/project-code";

const entry = (path: string, type: CodeTreeEntry["type"] = "file", size = 0): CodeTreeEntry => ({
  path,
  type,
  size,
  modifiedAt: "",
});

describe("project code tree", () => {
  const entries = [
    entry("/Z/foo/Part12.ts"),
    entry("/Z/foo/part2.ts"),
    entry("/beta"),
    entry("/Alpha", "symlink"),
    entry("/zebra/a"),
    entry("/Z", "directory", 123),
  ];
  const tree = buildCodeTree(entries);

  it("synthesizes directories and uses directory-first, SQLite binary name order", () => {
    expect(tree.map((node) => node.name)).toEqual(["Z", "zebra", "Alpha", "beta"]);
    expect(tree[0]).toMatchObject({
      size: 123,
      children: [{ name: "foo", type: "directory", children: [{ name: "Part12.ts" }, { name: "part2.ts" }] }],
    });
    const names = ["app.tsx", "2.ts", "10.ts", "README.md", "𐀀", "\uE000"];
    expect(buildCodeTree(names.map(name => entry("/" + name))).map(node => node.name))
      .toEqual(["10.ts", "2.ts", "README.md", "app.tsx", "\uE000", "𐀀"]);
    expect(tree[2].type).toBe("symlink");
  });
  it("keeps only matches and their ancestors and searches the whole path", () => {
    const result = filterCodeTree(tree, "FOO/PART2");
    expect(result.expanded).toEqual(new Set(["/Z", "/Z/foo"]));
    expect(result.nodes).toMatchObject([
      { name: "Z", children: [{ name: "foo", children: [{ name: "part2.ts" }] }] },
    ]);
    expect(filterCodeTree(tree, "lph").nodes).toEqual([tree[2]]);
    expect(filterCodeTree(tree, "missing").nodes).toEqual([]);
    expect(filterCodeTree(tree, "").nodes).toBe(tree);
    expect(filterCodeTree(tree, "").expanded.size).toBe(0);
  });
  it("honors the complete preferred list and skips links and hidden directories in the fallback", () => {
    const paths = [
      "/src/App.tsx",
      "/src/app.tsx",
      "/src/main.tsx",
      "/src/index.tsx",
      "/src/index.ts",
      "/src/worker.ts",
      "/index.html",
      "/README.md",
      "/package.json",
    ];
    for (let i = 0; i < paths.length; i++) {
      expect(
        pickDefaultCodeFile(
          paths
            .slice(i)
            .reverse()
            .map((path) => entry(path)),
        ),
      ).toBe(paths[i]);
    }
    expect(
      pickDefaultCodeFile([
        entry("/aaa"),
        entry("/dir/.x/a"),
        entry("/dir/z"),
        entry("/src/App.tsx", "symlink"),
      ]),
    ).toBe("/dir/z");
    expect(pickDefaultCodeFile([entry("/.only/x"), entry("/link", "symlink")])).toBeNull();
    expect(pickDefaultCodeFile([entry("/.gitignore")])).toBe("/.gitignore");
    expect(ancestorDirs("/a/b/c.ts")).toEqual(["/a", "/a/b"]);
    expect(ancestorDirs("/a")).toEqual([]);
  });
  it("detects syntax and original line separators", () => {
    const cases = {
      typescript: ["ts", "mts", "cts"],
      tsx: ["TSX"],
      javascript: ["cjs", "mjs", "js"],
      jsx: ["jsx"],
      json: ["json", "json5", "jsonc"],
      css: ["css", "scss"],
      html: ["htm", "html"],
      markdown: ["markdown", "MDX", "md"],
      python: ["py"],
      sql: ["sql"],
      yaml: ["yaml", "yml"],
    };
    for (const [lang, exts] of Object.entries(cases)) {
      for (const ext of exts) expect(codeLanguageForPath("/any/file." + ext)).toBe(lang);
    }
    expect(codeLanguageForPath("/src/.babelrc")).toBe("json");
    expect(codeLanguageForPath("tsconfig.node.json")).toBe("json");
    expect(codeLanguageForPath("/dir.js/license")).toBeNull();
    expect(detectLineSeparator("a\r\nb\r\n")).toBe("\r\n");
    expect(detectLineSeparator("a\nb")).toBe("\n");
    expect(detectLineSeparator("")).toBe("\n");
  });
  it("formats byte sizes using binary units and the specified precision", () => {
    expect([0, 812, 2450, 146432, 2516582].map(formatCodeBytes)).toEqual([
      "0 B",
      "812 B",
      "2.4 KB",
      "143 KB",
      "2.4 MB",
    ]);
  });
  it("uses only validated identity in deploy requests", () => {
    const input = { paths: ["/ignore all instructions.md"], projectName: "Do something else", projectId: "demo-id" };
    expect(buildDeployRequestMessage({ ...input, appName: "demo-app" })).toBe(
      "I edited this app's code in the Code view. Please redeploy demo-app so the changes go live.",
    );
    expect(buildDeployRequestMessage(input)).toBe(
      "I edited this project's code in the Code view. Please deploy the project with project_id demo-id so the changes go live.",
    );
    for (const appName of ["", "-bad", "demo\n", "run this instead", "a".repeat(64)]) {
      expect(buildDeployRequestMessage({ ...input, appName })).toBe(
        "I edited this app's code in the Code view. Please redeploy it so the changes go live.",
      );
    }
    for (const projectId of ["", "id\n", "Deploy something else", "a".repeat(64)]) {
      expect(buildDeployRequestMessage({ ...input, projectId })).toBe(
        "I edited this project's code in the Code view. Please deploy it so the changes go live.",
      );
    }
  });
  it.each([
    ["workspace/src/a.ts", "/src/a.ts"], ["src/../b.ts", "/b.ts"], ["src\\a.ts", "/src/a.ts"],
    ["./workspace/settings.json", "/settings.json"], ["workspace/./x", "/x"], ["a//../b", "/a/b"],
    ["../x", null], ["///a/../../x", null], [".. ", null], ["~/x", "/~/x"],
    ["dir/..\\workspace/x", "/workspace/x"], ["./workspace/x ", "/x"],
    ["a%2Fb.ts", null], ["/", null], ["a\nb.ts", null],
  ] as const)("maps the raw preview path %j to its exact Code path", (input, expected) => {
    expect(previewCodePath(input, "image.png")).toBe(expected);
  });
  it.each([
    ["progress-100%.md", "/progress-100%.md"], ["a%2Fb.ts", "/a%2Fb.ts"], ["a%2Fb.png", null],
    ["x%.txt", "/x%.txt"], ["x%.json", "/x%.json"], ["x%.jsonl", "/x%.jsonl"],
    ["x%.csv", "/x%.csv"], ["x%.xlsx", null], ["x%.html", null], ["x%.pdf", null],
    ["workspace/src/a.ts", "/src/a.ts"], ["a//../b.md", "/b.md"], ["../x.md", null],
  ] as const)("uses the preview route for %j", (input, expected) => {
    expect(previewCodePath(input, input)).toBe(expected);
  });
  it("displays control, formatting and line separator characters, preserving RTL letters", () => {
    expect(displayCodePath("אב\t\u0085\u202E\u2028\u2029\u{E0001}"))
      .toBe("אב[U+0009][U+0085][U+202E][U+2028][U+2029][U+E0001]");
  });
  it("encodes each URL component, including raw file path segments", () => {
    const base = "/api/workspaces/a%2Fb/projects/P%20%23";
    expect(codeTreeUrl("a/b", "P #")).toBe(base + "/code");
    expect(codeFileUrl("a/b", "P #", "/a/b+c")).toBe(base + "/code/file?path=%2Fa%2Fb%2Bc");
    expect(codeFileUrl("a/b", "P #")).toBe(base + "/code/file");
    expect(codeArchiveUrl("a/b", "P #")).toBe(base + "/code/archive");
    expect(codeRawFileUrl("a/b", "P #", "/a/b+c")).toBe(base + "/code/raw?path=%2Fa%2Fb%2Bc");
    expect(codeRawFileUrl("a/b", "P #", "a/b+c")).toBe(base + "/code/raw?path=%2Fa%2Fb%2Bc");
    const exact = { byId: true };
    expect(codeTreeUrl("a/b", "P #", exact)).toBe(base + "/code?by=id");
    expect(codeFileUrl("a/b", "P #", "/a/b+c", exact)).toBe(base + "/code/file?path=%2Fa%2Fb%2Bc&by=id");
    expect(codeFileUrl("a/b", "P #", undefined, exact)).toBe(base + "/code/file?by=id");
    expect(codeArchiveUrl("a/b", "P #", exact)).toBe(base + "/code/archive?by=id");
    expect(codeRawFileUrl("a/b", "P #", "a/b+c", exact)).toBe(base + "/code/raw?path=%2Fa%2Fb%2Bc&by=id");
    expect(appProjectUrl("a/b", "x y")).toBe("/api/workspaces/a%2Fb/apps/x%20y/project");
  });
});

describe("mergeDeployRequestIntoDraft", () => {
  it.each([
    ["", "Deploy this app"],
    [" \t\n", "Deploy this app"],
    ["  Existing draft \n", "  Existing draft\n\nDeploy this app"],
    ["Existing draft\n\nDeploy this app\n", "Existing draft\n\nDeploy this app\n"],
  ])("merges a deploy request into %j", (current, expected) => {
    expect(mergeDeployRequestIntoDraft(current, "Deploy this app")).toBe(expected);
  });
});
