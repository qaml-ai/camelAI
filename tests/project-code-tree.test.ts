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
  describeEditedFiles,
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
  it("describes edited paths and prepares app and project deploy messages", () => {
    const paths = ["/a", "/b", "/c", "/d", "/e"];
    expect(paths.map((_, i) => describeEditedFiles(paths.slice(0, i + 1)))).toEqual([
      "a",
      "a and b",
      "a, b and c",
      "a, b, c and 1 other file",
      "a, b, c and 2 other files",
    ]);
    const input = { paths: ["/src/App.tsx", "/src/index.css"], projectName: "Demo" };
    expect(buildDeployRequestMessage({ ...input, appName: "demo-app" })).toBe(
      "I edited src/App.tsx and src/index.css in the Code view. Please redeploy demo-app so the changes go live.",
    );
    expect(buildDeployRequestMessage(input)).toBe(
      "I edited src/App.tsx and src/index.css in the Code view of the Demo project. Please deploy it so the changes go live.",
    );
  });
  it("encodes each URL component, including raw file path segments", () => {
    const base = "/api/workspaces/a%2Fb/projects/P%20%23";
    expect(codeTreeUrl("a/b", "P #")).toBe(base + "/code");
    expect(codeFileUrl("a/b", "P #", "/a/b+c")).toBe(base + "/code/file?path=%2Fa%2Fb%2Bc");
    expect(codeFileUrl("a/b", "P #")).toBe(base + "/code/file");
    expect(codeArchiveUrl("a/b", "P #")).toBe(base + "/code/archive");
    expect(codeRawFileUrl("a/b", "P #", "/a/b+c")).toBe(base + "/code/raw?path=%2Fa%2Fb%2Bc");
    expect(codeRawFileUrl("a/b", "P #", "a/b+c")).toBe(base + "/code/raw?path=%2Fa%2Fb%2Bc");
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
