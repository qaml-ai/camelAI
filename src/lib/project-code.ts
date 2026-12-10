import { createPatch, OMIT_HEADERS } from "diff";
import { normalizeWorkspacePath, normalizeWorkspaceRoutePath } from "../../workers/main/src/workspace-path";
import { parseProjectCodePath } from "../../workers/main/src/project-code-access";
import { getPreviewType, isBinarySpreadsheet, usesTextPreviewRoute } from "@/components/chat-file-preview/file-type-utils";

function rawPreviewPath(path: string): string | null {
  if (path.includes("%")) return null;
  // The browser resolves dot segments before the route sees the decoded path.
  // Empty segments count toward its depth, and a final dot segment leaves a slash.
  const segments = path.replace(/^\/+/, "").split("/");
  const resolved: string[] = [];
  for (const part of segments) {
    if (part === "..") {
      if (!resolved.length) return null;
      resolved.pop();
    } else if (part !== ".") {
      resolved.push(part);
    }
  }
  if (segments.at(-1) === "." || segments.at(-1) === "..") resolved.push("");
  return "/" + resolved.join("/");
}

export function previewCodePath(path: string, filename: string, contentType?: string): string | null {
  if (typeof path.isWellFormed === "function" && !path.isWellFormed()) return null;
  const type = getPreviewType(filename, contentType);
  const textRoute = usesTextPreviewRoute(type, isBinarySpreadsheet(filename, contentType));
  const routePath = textRoute ? path : rawPreviewPath(path);
  if (routePath === null) return null;
  try {
    return parseProjectCodePath(normalizeWorkspacePath(normalizeWorkspaceRoutePath(routePath)));
  } catch {
    return null; // The route rejects traversal above the workspace root.
  }
}

export function displayCodePath(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, char =>
    `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`,
  );
}

export type CodeTreeEntry = {
  path: string;
  type: "file" | "directory" | "symlink";
  size: number;
  modifiedAt: string;
};

export type CodeTreeNode = Pick<CodeTreeEntry, "path" | "type" | "size"> & {
  name: string;
  children?: CodeTreeNode[];
};

export type CodeProject = { id: string; name: string; createdAt: string };
export const projectChangedMessage = "This project was deleted and recreated since you opened it, so your edits can't be saved here.";
export type AppProjectResponse = { project: CodeProject | null };
export type CodeApiError = { error?: string; code?: string; currentVersion?: string; limit?: number };
export type CodeTreeResponse = {
  project: CodeProject;
  editAccess: "allowed" | "plan" | "payment" | "role";
  upgradeBillingMode: "individual" | "team";
  canManageBilling: boolean;
  canEdit: boolean;
  entries: CodeTreeEntry[];
  truncated: boolean;
};
export type CodeSaveResponse = { path: string; version: string; size: number; modifiedAt: string };
export type CodeFile = { path: string; modifiedAt: string } & (
  | { kind: "text"; content: string; version: string; size: number }
  | { kind: "binary"; size: number }
  | { kind: "too_large"; size: number; limit: number }
  | { kind: "symlink" }
);
export type CodeTextFile = Extract<CodeFile, { kind: "text" }>;
export type CodeDraft = { content: string; baseVersion: string };
export type HeldCodeDraft = CodeDraft & { persisted: boolean };

export function ancestorDirs(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  return parts.slice(0, -1).map((_, index) => "/" + parts.slice(0, index + 1).join("/"));
}

// SQLite BINARY compares UTF-8 bytes, which orders valid Unicode by scalar value.
function compareNames(left: string, right: string): number {
  let offset = 0;
  while (offset < left.length && offset < right.length) {
    const a = left.codePointAt(offset)!;
    const b = right.codePointAt(offset)!;
    if (a !== b) return a - b;
    offset += a > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

export function buildCodeTree(entries: CodeTreeEntry[]): CodeTreeNode[] {
  const roots: CodeTreeNode[] = [];
  const byPath = new Map<string, CodeTreeNode>();
  function insert(path: string, type: CodeTreeEntry["type"], size: number): CodeTreeNode {
    const existing = byPath.get(path);
    if (existing) return existing;
    const slash = path.lastIndexOf("/");
    const siblings = slash > 0 ? insert(path.slice(0, slash), "directory", 0).children : roots;
    const node: CodeTreeNode = { path, name: path.slice(slash + 1), type, size };
    if (type === "directory") node.children = [];
    siblings?.push(node);
    byPath.set(path, node);
    return node;
  }
  for (const { path, type, size } of entries) {
    if (path !== "/") insert(path, type, size).size = size;
  }
  function sort(nodes: CodeTreeNode[]) {
    nodes.sort(
      (a, b) =>
        Number(b.type === "directory") - Number(a.type === "directory") ||
        compareNames(a.name, b.name),
    );
    for (const node of nodes) if (node.children) sort(node.children);
  }
  sort(roots);
  return roots;
}

export function filterCodeTree(nodes: CodeTreeNode[], query: string) {
  const expanded = new Set<string>();
  const search = query.toLowerCase();
  function filter(list: CodeTreeNode[]): CodeTreeNode[] {
    return list.flatMap((node) => {
      if (!node.children) return displayCodePath(node.path.slice(1)).toLowerCase().includes(search) ? [node] : [];
      const children = filter(node.children);
      if (!children.length) return [];
      expanded.add(node.path);
      return [{ ...node, children }];
    });
  }
  return { nodes: search ? filter(nodes) : nodes, expanded };
}

const defaultPaths = [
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

export function pickDefaultCodeFile(entries: CodeTreeEntry[]): string | null {
  const paths = new Set(entries.filter((entry) => entry.type === "file").map((entry) => entry.path));
  const preferred = defaultPaths.find((path) => paths.has(path));
  if (preferred) return preferred;
  function firstFile(nodes: CodeTreeNode[]): string | null {
    for (const node of nodes) {
      if (node.type === "file") return node.path;
      if (node.children && !node.name.startsWith(".")) {
        const path = firstFile(node.children);
        if (path) return path;
      }
    }
    return null;
  }
  return firstFile(buildCodeTree(entries));
}

export type CodeLanguage =
  | "javascript"
  | "jsx"
  | "typescript"
  | "tsx"
  | "json"
  | "css"
  | "html"
  | "markdown"
  | "python"
  | "sql"
  | "yaml";
const extensions: Record<string, CodeLanguage | undefined> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  json5: "json",
  css: "css",
  scss: "css",
  html: "html",
  htm: "html",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  py: "python",
  sql: "sql",
  yaml: "yaml",
  yml: "yaml",
};
export function codeLanguageForPath(path: string): CodeLanguage | null {
  const name = path.split("/").pop()?.toLowerCase() ?? "";
  if (name === ".babelrc") return "json";
  const ext = name.match(/\.([^.]+)$/)?.[1];
  return ext && Object.hasOwn(extensions, ext) ? (extensions[ext] ?? null) : null;
}

export function detectLineSeparator(text: string) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

export function formatCodeBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const mb = bytes >= 1024 * 1024;
  const value = bytes / (mb ? 1024 * 1024 : 1024);
  return `${value.toFixed(value < 10 ? 1 : 0)} ${mb ? "MB" : "KB"}`;
}

export function mergeDeployRequestIntoDraft(current: string, request: string): string {
  if (!current.trim()) return request;
  if (current.includes(request)) return current;
  return current.replace(/\s+$/, "") + "\n\n" + request;
}

type ChangeRequestTarget = { path: string; appName?: string | null; projectName: string };

function changeRequestTarget({ path, appName, projectName }: ChangeRequestTarget) {
  return `\`${displayCodePath(path.replace(/^\//, ""))}\` in ${appName || `the ${projectName} project`}`;
}

export function buildChangeRequestDraft(target: ChangeRequestTarget) {
  return `Change ${changeRequestTarget(target)}: `;
}

export function buildApplyEditsDraft({ saved, edited, ...target }: ChangeRequestTarget & { saved: string; edited: string }) {
  const intro = `Make these changes to ${changeRequestTarget(target)}:`;
  const diff = createPatch(target.path, saved, edited, "", "", {
    context: 3,
    headerOptions: OMIT_HEADERS,
    maxEditLength: 4000, // Each changed line takes at least two characters in a patch.
  });
  return !diff || diff.length > 8000 ? intro : `${intro}\n\n\`\`\`diff\n${diff}\`\`\``;
}

export function buildDeployRequestMessage({
  appName,
  projectId,
}: {
  appName?: string | null;
  projectId: string;
}) {
  if (appName != null) {
    const target = typeof appName === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(appName) ? appName : "it";
    return `I edited this app's code in the Code view. Please redeploy ${target} so the changes go live.`;
  }
  const target = typeof projectId === "string" && /^[a-z0-9-]{1,63}$/.test(projectId) ? `the project with project_id ${projectId}` : "it";
  return `I edited this project's code in the Code view. Please deploy ${target} so the changes go live.`;
}

type ProjectLookup = { byId?: boolean };

function codeUrl(workspaceId: string, project: string, endpoint: string, options?: ProjectLookup, path?: string) {
  const params = new URLSearchParams();
  if (path !== undefined) params.set("path", path);
  if (options?.byId) params.set("by", "id");
  const base = `/api/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(project)}/code${endpoint}`;
  return params.size ? base + "?" + params.toString() : base;
}
export const codeTreeUrl = (id: string, project: string, options?: ProjectLookup) =>
  codeUrl(id, project, "", options);
export const codeFileUrl = (id: string, project: string, path?: string, options?: ProjectLookup) =>
  codeUrl(id, project, "/file", options, path);
export const codeArchiveUrl = (id: string, project: string, options?: ProjectLookup) =>
  codeUrl(id, project, "/archive", options);
export const codeRawFileUrl = (id: string, project: string, path: string, options?: ProjectLookup) =>
  codeUrl(id, project, "/raw", options, path.startsWith("/") ? path : "/" + path);
export const appProjectUrl = (id: string, scriptName: string) =>
  `/api/workspaces/${encodeURIComponent(id)}/apps/${encodeURIComponent(scriptName)}/project`;

export type CodeFileState = {
  path: string | null;
  status: "idle" | "loading" | "ready" | "error";
  file: CodeFile | null;
  baseContent: string;
  baseVersion: string | null;
  draft: string;
  dirty: boolean;
  saving: boolean;
  /** Snapshot submitted by the in-flight PUT. The editor can still receive keystrokes. */
  savingContent?: string;
  justSaved: boolean;
  justUpdated: boolean;
  problem:
    | null
    | { kind: "conflict"; currentVersion: string }
    | { kind: "deleted" }
    | { kind: "project_changed"; message: string }
    | { kind: "save_error"; message: string; retryable: boolean };
  comparing: { latest: CodeTextFile } | null;
  restoredDraft: boolean;
  heldDraft: HeldCodeDraft | null;
  error: string | null;
};

export const initialCodeFileState: CodeFileState = {
  path: null,
  status: "idle",
  file: null,
  baseContent: "",
  baseVersion: null,
  draft: "",
  dirty: false,
  saving: false,
  justSaved: false,
  justUpdated: false,
  problem: null,
  comparing: null,
  restoredDraft: false,
  heldDraft: null,
  error: null,
};

type CodeFileAction =
  | { type: "open"; path: string; heldDraft?: HeldCodeDraft | null }
  | { type: "drafts_cleared"; latest: CodeFile | null }
  | { type: "load_success"; file: CodeFile; draft?: CodeDraft | null; editAccess?: CodeTreeResponse["editAccess"] }
  | { type: "load_error"; message: string }
  | { type: "edit"; text: string }
  | ({ type: "save_success" } & Omit<CodeSaveResponse, "path">)
  | { type: "save_project_changed"; message: string; detachedEdits?: string }
  | { type: "save_conflict"; currentVersion: string }
  | { type: "save_error"; message: string; retryable: boolean }
  | { type: "compare_open"; latest: CodeTextFile }
  | { type: "refreshed" | "use_latest"; file: CodeFile }
  | { type: "keep_mine_rebase"; latestVersion: string; latest?: CodeTextFile }
  | {
      type:
        | "not_found"
        | "discard"
        | "discard_held"
        | "save_deleted"
        | "save_start"
        | "save_refused"
        | "compare_close"
        | "saved_label_expired"
        | "updated_label_expired"
        | "dismiss_restored";
    };

function loaded(file: CodeFile, stored?: CodeDraft | null): CodeFileState {
  const baseContent = file.kind === "text" ? file.content : "";
  const version = file.kind === "text" ? file.version : null;
  const restore = file.kind === "text" && stored && stored.content !== baseContent ? stored : null;
  return {
    ...initialCodeFileState,
    status: "ready",
    file,
    path: file.path,
    baseContent,
    baseVersion: restore?.baseVersion ?? version,
    draft: restore?.content ?? baseContent,
    dirty: !!restore,
    restoredDraft: !!restore,
    problem:
      restore && version !== restore.baseVersion ? { kind: "conflict", currentVersion: version! } : null,
  };
}

export function codeFileReducer(state: CodeFileState, action: CodeFileAction): CodeFileState {
  switch (action.type) {
    case "open": {
      const heldDraft = action.heldDraft === undefined && action.path === state.path
        ? state.heldDraft : action.heldDraft ?? null;
      return { ...initialCodeFileState, path: action.path, status: "loading", heldDraft };
    }
    case "load_success": {
      const { file, draft, editAccess } = action;
      if (state.heldDraft) {
        return editAccess === "allowed" && file.kind === "text"
          ? loaded(file, state.heldDraft) : { ...loaded(file), heldDraft: state.heldDraft };
      }
      if ((editAccess === "plan" || editAccess === "payment") && file.kind === "text" && draft && file.content !== draft.content) {
        return { ...loaded(file), heldDraft: { ...draft, persisted: true } };
      }
      return loaded(file, draft);
    }
    case "load_error":
      return { ...state, status: "error", error: action.message };
    case "not_found":
      return { ...initialCodeFileState, path: state.path, status: "error", heldDraft: state.heldDraft };
    case "edit":
      return { ...state, draft: action.text, dirty: action.text !== state.baseContent, justSaved: false };
    case "drafts_cleared":
      if (state.heldDraft) return { ...state, heldDraft: null };
      if (!state.dirty && !state.saving && !state.problem) return state;
      if (state.problem?.kind === "deleted" || state.problem?.kind === "project_changed")
        return { ...initialCodeFileState, path: state.path, status: "error" };
      return state.file ? loaded(action.latest ?? state.file) : state;
    case "discard":
      return state.file ? loaded(state.file) : initialCodeFileState;
    case "discard_held":
      return { ...state, heldDraft: null };
    case "save_start":
      return { ...state, saving: true, savingContent: state.draft, justSaved: false };
    case "save_refused":
      return { ...state, saving: false, savingContent: undefined, problem: null };
    case "save_success": {
      if (state.file?.kind !== "text") return state;
      const content = state.savingContent ?? state.draft;
      const file = {
        ...state.file,
        content,
        version: action.version,
        size: action.size,
        modifiedAt: action.modifiedAt,
      };
      const dirty = state.draft !== content;
      return { ...loaded(file), draft: state.draft, dirty, justSaved: !dirty };
    }
    case "save_conflict":
      return {
        ...state,
        saving: false,
        savingContent: undefined,
        problem: { kind: "conflict", currentVersion: action.currentVersion },
      };
    case "save_deleted":
    case "save_project_changed": {
      const failed: CodeFileState = {
        ...state,
        saving: false,
        savingContent: undefined,
        comparing: null,
        problem: action.type === "save_project_changed"
          ? { kind: "project_changed", message: action.message }
          : { kind: "deleted" },
      };
      if (action.type !== "save_project_changed" || action.detachedEdits === undefined) return failed;
      // A copy from a replaced project has no base version in the current project.
      return {
        ...failed,
        status: "ready",
        draft: action.detachedEdits,
        baseVersion: null,
        dirty: true,
        heldDraft: null,
        restoredDraft: false,
      };
    }
    case "save_error":
      return {
        ...state,
        saving: false,
        savingContent: undefined,
        problem: { kind: "save_error", message: action.message, retryable: action.retryable },
      };
    case "compare_open":
      return { ...state, comparing: { latest: action.latest } };
    case "compare_close":
      return { ...state, comparing: null };
    case "use_latest":
      return loaded(action.file);
    case "keep_mine_rebase": {
      const file = action.latest ?? state.comparing?.latest ?? state.file;
      const baseContent = file?.kind === "text" ? file.content : state.baseContent;
      return {
        ...state,
        file,
        baseContent,
        baseVersion: action.latestVersion,
        dirty: state.draft !== baseContent,
        comparing: null,
        problem: null,
      };
    }
    case "refreshed": {
      if (state.problem?.kind === "project_changed") return state;
      const file = action.file;
      if (state.dirty) {
        if (file.kind === "text" && file.version === state.baseVersion) return state;
        return {
          ...state,
          problem: { kind: "conflict", currentVersion: file.kind === "text" ? file.version : "" },
        };
      }
      if (file.kind === "text" && state.file?.kind === "text" && file.version === state.baseVersion)
        return state;
      return { ...loaded(file), heldDraft: state.heldDraft, justUpdated: state.file?.kind === "text" && file.kind === "text" };
    }
    case "updated_label_expired":
      return { ...state, justUpdated: false };
    case "saved_label_expired":
      return { ...state, justSaved: false };
    case "dismiss_restored":
      return { ...state, restoredDraft: false };
  }
}
