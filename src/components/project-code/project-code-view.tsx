import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useBlocker, useLocation, useNavigate } from "react-router";
import {
  CircleAlert,
  Copy,
  FileCode2,
  FileQuestion,
  FolderOpen,
  FolderX,
  GitCompareArrows,
  History,
  Link2,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  buildApplyEditsDraft,
  buildChangeRequestDraft,
  buildDeployRequestMessage,
  codeArchiveUrl,
  codeFileReducer,
  codeFileUrl,
  codeRawFileUrl,
  codeTreeUrl,
  displayCodePath,
  initialCodeFileState,
  pickDefaultCodeFile,
  projectChangedMessage,
  type CodeApiError,
  type CodeFile,
  type CodeFileState,
  type CodeProject,
  type CodeSaveResponse,
  type CodeTextFile,
  type CodeTreeResponse,
  type HeldCodeDraft,
} from "@/lib/project-code";
import { useOptionalAuthData } from "@/hooks/use-auth-data";
import {
  checkForMissedDraftClear, clearCodeDraft, clearLocalCodeDrafts, codeDraftEpoch, loadCodeDraft,
  onCodeDraftsCleared, purgeCodeDraftsExcept, saveCodeDraft,
} from "@/lib/project-code-drafts";
import { cn } from "@/lib/utils";
import { CodeDiffView } from "./code-diff-view";
import { clearCodeCheckout, readCodeCheckout, rememberCodeCheckout } from "@/lib/code-checkout-return";
import { useBillingDialogPresence } from "@/hooks/use-billing-dialog-presence";
import { useCodeCheckoutReturn } from "./use-code-checkout-return";
import { billingActionLabel, CodeEditAccess, editAccessCopy, heldEditsBody } from "./code-edit-access";
import { CodeEditor } from "./code-editor";
import { CodeFileTree } from "./code-file-tree";
import { CodeFilePreview } from "./code-file-preview";
import { codeLoadError, CodeEditorSkeleton, CodeViewState, ProjectCodeViewSkeleton } from "./code-view-state";
import { ProjectSaveBar } from "./project-save-bar";
import { useRegisterProjectCodeView } from "./project-code-leave-guard";

export type ProjectCodeViewProps = {
  workspaceId: string;
  projectRef: string;
  refIsProjectId?: boolean;
  /** Omit to open the default file, or pass null to leave the selection empty. */
  initialPath?: string | null;
  layout: "panel" | "page";
  refreshKey?: number;
  appName?: string | null;
  previewTabId?: string;
  onRequestChange?: ((text: string) => void) | null;
  onRequestDeploy?: ((message: string) => void) | null;
  onRequestChat?: () => void;
};

function Banner({
  icon: Icon,
  tone = "quiet",
  iconColor,
  title,
  body,
  actions,
  onDismiss,
}: {
  icon: LucideIcon;
  tone?: "quiet" | "warning" | "error";
  iconColor?: string;
  title?: string;
  body: ReactNode;
  actions?: ReactNode;
  onDismiss?: () => void;
}) {
  return (
    <div
      className={cn(
        "flex items-start gap-2.5 border-b px-3 py-2.5 text-xs",
        {
          quiet: "border-border bg-muted/40",
          warning: "border-amber-500/30 bg-amber-500/10",
          error: "border-destructive/30 bg-destructive/10",
        }[tone],
      )}
    >
      <Icon
        className={cn(
          "mt-px size-4 shrink-0",
          iconColor ?? (tone === "error" ? "text-destructive" : "text-muted-foreground"),
        )}
      />
      <div className="min-w-0 flex-1">
        {title && <p className="font-medium text-foreground">{title}</p>}
        <p className={title ? "mt-0.5 text-muted-foreground" : "text-foreground"}>{body}</p>
        {actions && <div className="mt-2 flex flex-wrap gap-1.5">{actions}</div>}
      </div>
      {onDismiss && (
        <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={onDismiss}>
          <X />
        </Button>
      )}
    </div>
  );
}

export async function responseError(response: Response) {
  const json = await response.json<CodeApiError>().catch(() => null);
  return Object.assign(new Error(json?.error || response.statusText || String(response.status)), { code: json?.code });
}

const connectionError = "Check your connection and try again.";
const editModeKey = "camelai:code-edit-mode:v1";
type ReadMode = "open" | "refresh" | "review" | "latest";
type Dialog = "leave" | "discard" | "discardHeld" | "latest" | "replace";
type SessionTree = CodeTreeResponse & { awaitingEditAccess?: boolean };

function needsLeaveConfirmation(state: CodeFileState) {
  return state.dirty || state.heldDraft?.persisted === false;
}

function hasDetachedEdits(state: CodeFileState) {
  return state.problem?.kind === "project_changed" && state.baseVersion === null;
}

function ProjectCodeSession({
  userId,
  workspaceId,
  projectRef,
  refIsProjectId,
  initialPath,
  layout,
  refreshKey,
  appName,
  previewTabId,
  onRequestChange,
  onRequestDeploy,
  onRequestChat,
}: ProjectCodeViewProps & { userId?: string }) {
  const [tree, setTree] = useState<SessionTree | null>(null);
  const canSave = tree?.editAccess === "allowed" && !tree.awaitingEditAccess;
  const [treeError, setTreeError] = useState<"missing" | "unavailable" | "ambiguous" | "error" | null>(null);
  const [retry, setRetry] = useState(0);
  const location = useLocation();
  const navigate = useNavigate();
  const { openPlanUpgrade } = useBillingDialogPresence();
  const [returnSelection] = useState(() => readCodeCheckout(location, userId, workspaceId));
  const refresh = useCallback(() => setRetry(n => n + 1), []);
  const checkoutResult = useCodeCheckoutReturn(refresh);
  const [showEdits, setShowEdits] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [typingTarget, setTypingTarget] = useState<HTMLElement | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const notifiedPaths = useRef(new Set<string>());
  const [state, dispatch] = useReducer(codeFileReducer, initialCodeFileState);
  const { heldDraft } = state;
  const detachedEdits = hasDetachedEdits(state);
  const guardLeave = needsLeaveConfirmation(state);
  const current = useRef(state);
  useLayoutEffect(() => {
    current.current = state;
  }, [state]);
  const latestRead = useRef<CodeFile | null>(null);
  const fileRequest = useRef<AbortController | null>(null);
  const saveRequest = useRef<AbortController | null>(null);
  const refreshAfterSave = useRef(false);
  const [savedPaths, setSavedPaths] = useState<string[]>([]);
  const [deployBar, setDeployBar] = useState<"saved" | "message_added" | "dismissed">("saved");
  const deployHandedOff = useRef(false);
  const [editMode, setEditMode] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const discardHeldButton = useRef<HTMLButtonElement>(null);
  const returnFocusOnClose = useRef<HTMLElement | null>(null);
  const leave = useRef<{ resolve(answer: boolean): void; beforeDiscard?: () => boolean } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(Infinity);
  const narrow = width < 560;
  const [treePreference, setTreePreference] = useState<boolean | null>(null);
  const treeShown = treePreference ?? !narrow;
  const project = tree?.project;
  const loadedTree = useRef<SessionTree | null>(null);
  const flushDraft = useRef<(() => boolean) | null>(null);

  useLayoutEffect(() => {
    if (state.restoredDraft && tree?.editAccess === "allowed") setEditMode(true);
  }, [state.restoredDraft, tree?.editAccess]);

  function restoreEditPreference(allowed: boolean) {
    try {
      setEditMode(allowed && localStorage.getItem(editModeKey) === "on");
    } catch {
      setEditMode(false);
    }
  }

  function toggleEditing() {
    setEditMode(!editMode);
    try {
      localStorage.setItem(editModeKey, editMode ? "off" : "on");
    } catch {
      // Editing still works for the lifetime of this view.
    }
  }

  useLayoutEffect(() => {
    const element = root.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!narrow || !treeShown) return;
    function outside(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        !root.current?.contains(event.target) && !dialog
      )
        setTreePreference(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && !dialog) setTreePreference(false);
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [narrow, treeShown, dialog]);

  useLayoutEffect(() => {
    if (!userId || !project || !state.path || !state.baseVersion || !state.dirty) {
      flushDraft.current = null;
      return;
    }
    const location = { userId, workspaceId, projectId: project.id, createdAt: project.createdAt, path: state.path };
    const draft = { content: state.draft, baseVersion: state.baseVersion };
    const epoch = codeDraftEpoch();
    const flush = () => saveCodeDraft(location, draft, epoch);
    flushDraft.current = flush;
    const timer = window.setTimeout(() => {
      if (flushDraft.current === flush) flush();
    }, 300);
    return () => window.clearTimeout(timer);
  }, [userId, workspaceId, project, state.path, state.draft, state.baseVersion, state.dirty]);

  useLayoutEffect(() => {
    if (userId) purgeCodeDraftsExcept(userId);
    return onCodeDraftsCleared(() => {
      flushDraft.current = null;
      saveRequest.current?.abort();
      saveRequest.current = null;
      // Leave ordinary file loads running. A pending conflict review belongs to the discarded draft.
      if (current.current.dirty) fileRequest.current?.abort();
      const action = { type: "drafts_cleared", latest: latestRead.current } as const;
      // Logout can navigate before React commits the discard. Release the navigation guards now.
      current.current = codeFileReducer(current.current, action);
      dispatch(action);
      setShowEdits(false);
      setDialog(null);
      leave.current?.resolve(false);
      leave.current = null;
    });
  }, [userId]);

  useEffect(
    () => () => {
      fileRequest.current?.abort();
      saveRequest.current?.abort();
      flushDraft.current?.();
      leave.current?.resolve(false);
    },
    [],
  );

  useEffect(() => {
    if (!guardLeave) return;
    function beforeUnload(e: BeforeUnloadEvent) {
      if (!needsLeaveConfirmation(current.current)) return;
      flushDraft.current?.();
      e.preventDefault();
      e.returnValue = "";
    }
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [guardLeave]);

  useEffect(() => {
    if (!state.justUpdated) return;
    const timer = setTimeout(() => dispatch({ type: "updated_label_expired" }), 4000);
    return () => clearTimeout(timer);
  }, [state.justUpdated, state.baseVersion]);

  useEffect(() => {
    if (deployBar !== "message_added") return;
    const timer = window.setTimeout(() => setDeployBar("saved"), 10_000);
    return () => window.clearTimeout(timer);
  }, [deployBar]);

  useEffect(() => {
    if (deployHandedOff.current) {
      deployHandedOff.current = false;
      setSavedPaths([]);
      setDeployBar("saved");
    }
  }, [refreshKey]);

  const requestLeave = useCallback((beforeDiscard?: () => boolean): Promise<boolean> => {
    if (!needsLeaveConfirmation(current.current)) return Promise.resolve(true);
    if (leave.current) return Promise.resolve(false);
    setDialog(current.current.heldDraft ? "discardHeld" : "leave");
    return new Promise((resolve) => {
      leave.current = { resolve, beforeDiscard };
    });
  }, []);
  useRegisterProjectCodeView({ dirty: guardLeave, requestLeave });
  const blocker = useBlocker(useCallback(() => needsLeaveConfirmation(current.current), []));
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    void requestLeave().then((ok) => (ok ? blocker.proceed() : blocker.reset()));
  }, [blocker, requestLeave]);

  const readFile = useCallback(
    async (path: string, project: CodeProject, mode: ReadMode, unsaved?: HeldCodeDraft | null) => {
      fileRequest.current?.abort();
      const request = new AbortController();
      fileRequest.current = request;
      const draftEpoch = codeDraftEpoch();
      if (mode === "open") {
        latestRead.current = null;
        setShowEdits(false);
        setPopoverOpen(false);
        setTypingTarget(null);
        setAnnouncement("");
        dispatch({ type: "open", path, heldDraft: unsaved });
      }
      try {
        const response = await fetch(codeFileUrl(workspaceId, project.id, path, { byId: true }), {
          credentials: "same-origin",
          signal: request.signal,
        });
        if (request.signal.aborted) return;
        if (response.status === 404) {
          dispatch({ type: mode !== "open" && current.current.dirty ? "save_deleted" : "not_found" });
          return;
        }
        if (!response.ok) throw await responseError(response);
        const file: CodeFile = await response.json();
        if (request.signal.aborted) return;
        latestRead.current = file;
        const location = userId ? { userId, workspaceId, projectId: project.id, createdAt: project.createdAt, path } : null;
        switch (mode) {
          case "open": {
            const stored = location && loadCodeDraft(location);
            const draft = draftEpoch === codeDraftEpoch() ? stored : null;
            dispatch({ type: "load_success", file, draft, editAccess: loadedTree.current?.editAccess });
            break;
          }
          case "refresh":
            dispatch({ type: "refreshed", file });
            break;
          case "review":
            if (file.kind === "text") return file;
            setDialog("latest");
            break;
          case "latest":
            flushDraft.current = null;
            if (location) clearCodeDraft(location);
            dispatch({ type: "use_latest", file });
            break;
        }
      } catch (error) {
        if (request.signal.aborted) return;
        console.error("Couldn't open this file", error);
        const message = error instanceof Error && "code" in error && error.code === "storage_error"
          ? error.message : codeLoadError;
        if (mode === "open" || !current.current.dirty) dispatch({ type: "load_error", message });
        else toast.error(message);
      }
    },
    [userId, workspaceId],
  );

  useEffect(() => {
    const request = new AbortController();
    async function loadTree() {
      const previous = loadedTree.current;
      const pinnedId = previous?.project.id;
      const url = codeTreeUrl(workspaceId, pinnedId ?? projectRef, { byId: !!pinnedId || refIsProjectId });
      const response = await fetch(url, {
        credentials: "same-origin",
        signal: request.signal,
      });
      if (request.signal.aborted) return;
      if (response.status === 404) {
        setTreeError("missing");
        checkoutResult(false);
        return;
      }
      if (!response.ok) {
        const error = await responseError(response);
        if (request.signal.aborted) return;
        if (response.status === 409 && error.code === "project_unavailable") {
          setTreeError("unavailable");
          checkoutResult(false);
          return;
        }
        if (response.status === 409 && error.code === "ambiguous_project") {
          setTreeError("ambiguous");
          checkoutResult(false);
          return;
        }
        throw error;
      }
      const result: CodeTreeResponse = await response.json();
      if (request.signal.aborted || previous !== loadedTree.current) return;
      setTreeError(null);
      const projectChanged = !previous || previous.project.id !== result.project.id || previous.project.createdAt !== result.project.createdAt;
      const accessChanged = previous?.editAccess !== result.editAccess;
      loadedTree.current = result;
      if (projectChanged) notifiedPaths.current.clear();
      if (projectChanged || accessChanged) restoreEditPreference(result.canEdit);
      checkoutResult(result.canEdit);
      setTree(result);
      const open = current.current;
      if (open.path) {
        if (hasDetachedEdits(open)) return;
        if (projectChanged || accessChanged || (open.heldDraft && result.editAccess === "allowed")) {
          const persisted = flushDraft.current?.() ?? false;
          // Flushing can discover a logout and synchronously clear the live draft.
          const live = current.current;
          if (projectChanged) setSavedPaths([]);
          setDialog(null);
          leave.current?.resolve(false);
          leave.current = null;
          saveRequest.current?.abort();
          saveRequest.current = null;
          if (!projectChanged && live.dirty && result.editAccess === "role") {
            // A role downgrade keeps the ordinary unsaved editor visible, read-only.
            if (live.saving) dispatch({ type: "save_refused" });
            void readFile(open.path, result.project, "refresh");
            return;
          }
          let unsaved = live.heldDraft;
          if (live.dirty && live.baseVersion) {
            unsaved = { content: live.draft, baseVersion: live.baseVersion, persisted };
          }
          if (projectChanged && unsaved?.persisted === false) {
            fileRequest.current?.abort();
            dispatch({ type: "save_project_changed", message: projectChangedMessage, detachedEdits: unsaved.content });
            return;
          }
          void readFile(open.path, result.project, "open", projectChanged ? null : unsaved);
          return;
        }
        if (saveRequest.current) {
          refreshAfterSave.current = true;
          return;
        }
        if (
          !result.truncated &&
          !result.entries.some((entry) => entry.path === open.path && entry.type !== "directory")
        ) {
          fileRequest.current?.abort();
          dispatch({ type: open.dirty ? "save_deleted" : "not_found" });
        } else {
          void readFile(open.path, result.project, open.status === "ready" ? "refresh" : "open");
        }
      } else {
        const restored = returnSelection?.projectId === result.project.id && returnSelection.createdAt === result.project.createdAt;
        if (restored) clearCodeCheckout();
        const defaultPath = initialPath === undefined ? pickDefaultCodeFile(result.entries) : initialPath;
        const path = restored ? returnSelection.path : defaultPath;
        if (path) void readFile(path, result.project, "open");
      }
    }
    void loadTree().catch((error) => {
      if (!request.signal.aborted) {
        console.error("Couldn't load the files", error);
        setTreeError("error");
        checkoutResult(false);
      }
    });
    return () => request.abort();
  }, [workspaceId, projectRef, refIsProjectId, initialPath, readFile, retry, refreshKey, returnSelection, checkoutResult]);

  const clearDraft = () => {
    flushDraft.current = null;
    if (userId && state.path && project && !detachedEdits) clearCodeDraft({ userId, workspaceId, projectId: project.id, createdAt: project.createdAt, path: state.path });
  };

  async function save(reviewedFile?: CodeTextFile): Promise<boolean> {
    if (checkForMissedDraftClear()) return false;
    const open = current.current;
    const version = reviewedFile?.version ?? open.baseVersion;
    if (
      !canSave || loadedTree.current !== tree ||
      !editMode ||
      !open.path ||
      !version ||
      (!open.dirty && !reviewedFile) ||
      saveRequest.current ||
      (open.problem?.kind === "conflict" && !reviewedFile) ||
      open.problem?.kind === "deleted" || open.problem?.kind === "project_changed"
    )
      return false;
    const { path, draft: content } = open;
    const request = new AbortController();
    saveRequest.current = request;
    refreshAfterSave.current = false;
    fileRequest.current?.abort();
    if (reviewedFile) dispatch({ type: "keep_mine_rebase", latestVersion: reviewedFile.version, latest: reviewedFile });
    dispatch({ type: "save_start" });
    try {
      const response = await fetch(codeFileUrl(workspaceId, tree.project.id, undefined, { byId: true }), {
        method: "PUT",
        credentials: "same-origin",
        signal: request.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, content, baseVersion: version, projectCreatedAt: tree.project.createdAt }),
      });
      if (response.ok) {
        const saved: CodeSaveResponse = await response.json();
        if (request.signal.aborted) return false;
        latestRead.current = null; // The successful PUT advances the saved copy in the reducer.
        clearDraft();
        dispatch({ type: "save_success", ...saved });
        setSavedPaths((paths) => (paths.includes(path) ? paths : [...paths, path]));
        setDeployBar("saved");
        return current.current.draft === content;
      } else {
        const detail: CodeApiError = await response.json<CodeApiError>().catch(() => ({}));
        if (request.signal.aborted) return false;
        switch (response.status) {
          case 409:
            if (detail.code === "project_changed") {
              dispatch({ type: "save_project_changed", message: detail.error || response.statusText });
            } else if (detail.code === "storage_error") {
              dispatch({ type: "save_error", message: detail.error || response.statusText, retryable: false });
            } else {
              dispatch({ type: "save_conflict", currentVersion: detail.currentVersion ?? "" });
            }
            break;
          case 404:
            dispatch({ type: "save_deleted" });
            break;
          case 403:
            if (detail.code === "code_editing_requires_paid_plan") {
              if (loadedTree.current) {
                loadedTree.current = { ...loadedTree.current, awaitingEditAccess: true };
                setTree(loadedTree.current);
              }
              dispatch({ type: "save_refused" });
              flushDraft.current?.();
              refreshAfterSave.current = true;
              break;
            }
            dispatch({
              type: "save_error",
              message: "You have view-only access to this workspace.",
              retryable: false,
            });
            break;
          case 429:
            dispatch({
              type: "save_error",
              message: detail.error || "This file is busy saving other changes. Try again in a moment.",
              retryable: true,
            });
            break;
          case 413:
            dispatch({
              type: "save_error",
              message: "This file is over 1 MB, so it can't be saved here.",
              retryable: false,
            });
            break;
          default:
            dispatch({
              type: "save_error",
              message: response.status >= 500 ? connectionError : detail.error || response.statusText,
              retryable: response.status >= 500,
            });
        }
      }
    } catch {
      if (!request.signal.aborted)
        dispatch({ type: "save_error", message: connectionError, retryable: true });
    } finally {
      if (saveRequest.current === request) {
        saveRequest.current = null;
        if (!request.signal.aborted && refreshAfterSave.current) setRetry((n) => n + 1);
      }
    }
    return false;
  }

  async function select(path: string) {
    if (path !== state.path) {
      if (!project || !(await requestLeave())) return;
      saveRequest.current?.abort();
      saveRequest.current = null;
      void readFile(path, project, "open");
    }
    if (narrow) setTreePreference(false);
  }

  function finishDialog(allowed: boolean) {
    setDialog(null);
    leave.current?.resolve(allowed);
    leave.current = null;
  }

  async function reviewConflict(choice: "compare" | "replace") {
    if (!state.path || !project) return;
    const latest = await readFile(state.path, project, "review");
    if (!latest) return;
    if (choice === "replace") await save(latest);
    else dispatch({ type: "compare_open", latest });
  }

  function resolveDialog(confirmed: boolean) {
    if (confirmed && leave.current?.beforeDiscard?.() === false) confirmed = false;
    if (!confirmed && dialog === "discardHeld") returnFocusOnClose.current = discardHeldButton.current;
    if (confirmed) {
      if (dialog === "discardHeld") {
        clearDraft();
        dispatch({ type: "discard_held" });
        setShowEdits(false);
      } else if (dialog === "replace") {
        void reviewConflict("replace");
      } else if (dialog === "latest") {
        if (state.path && project) void readFile(state.path, project, "latest");
      } else {
        fileRequest.current?.abort();
        saveRequest.current?.abort();
        saveRequest.current = null;
        clearDraft();
        dispatch({ type: targetGone ? "not_found" : "discard" });
      }
    }
    finishDialog(confirmed);
  }

  async function saveAndContinue() {
    const pending = leave.current;
    const saved = !current.current.dirty || await save();
    if (leave.current === pending) finishDialog(saved);
  }

  function requestDeployment() {
    if (!onRequestDeploy || !tree) return;
    onRequestDeploy(buildDeployRequestMessage({ appName, projectId: tree.project.id }));
    if (layout === "panel") {
      deployHandedOff.current = true;
      setDeployBar("message_added");
    }
  }

  const gate = tree && (tree.editAccess === "plan" || tree.editAccess === "payment")
    ? { editAccess: tree.editAccess, canManageBilling: tree.canManageBilling, upgradeBillingMode: tree.upgradeBillingMode } : null;
  function seePlans(returnFocus: HTMLElement | null) {
    if (!tree || !state.path) return;
    const returnTo = location.pathname + location.search + location.hash;
    rememberCodeCheckout(returnTo, userId, workspaceId, {
      projectId: tree.project.id, createdAt: tree.project.createdAt, path: state.path, tabId: previewTabId,
    });
    if (!openPlanUpgrade("code_editing", { returnTo, billingMode: tree.upgradeBillingMode, returnFocus })) {
      void navigate("/settings/organization/billing?view=plans");
    }
  }
  const fixPayment = () => void navigate("/settings/organization/billing");
  function blockedEdit(content: HTMLElement) {
    if (!gate || !state.path || popoverOpen || notifiedPaths.current.has(state.path)) return;
    notifiedPaths.current.add(state.path);
    setTypingTarget(content);
    setPopoverOpen(true);
    const { title, body } = editAccessCopy({ ...gate, canAskCamelCode: !!onRequestChange });
    setAnnouncement(`${title}. ${body}`);
  }

  const displayedPath = displayCodePath(state.path ?? "");
  const segments = displayedPath.split("/").filter(Boolean);
  const filename = segments.at(-1);
  const dialogPath = <span className="break-all font-mono">{segments.join("/")}</span>;
  const conflict = state.problem?.kind === "conflict";
  const targetGone = state.problem?.kind === "deleted" || state.problem?.kind === "project_changed";
  const canSaveAndContinue = dialog === "leave" && canSave && !conflict && !targetGone;
  const dialogCopy = {
    leave: {
      title: canSaveAndContinue ? "Save your changes?" : "Discard unsaved changes?",
      description: canSaveAndContinue
        ? <>You have unsaved edits to {dialogPath}.</>
        : <>Your edits to {dialogPath} haven't been saved.</>,
      cancel: "Keep editing",
      action: "Discard",
    },
    discardHeld: {
      title: "Discard your unsaved edits?",
      description: `Your edits to ${filename} will be deleted from this browser. This can't be undone.`,
      cancel: "Keep edits",
      action: "Discard edits",
    },
    discard: {
      title: "Discard your changes?",
      description: <>{dialogPath} goes back to its last saved version.</>,
      cancel: "Keep editing",
      action: "Discard",
    },
    latest: {
      title: "Discard your edits?",
      description: <>{dialogPath} will be replaced by the newer saved version.</>,
      cancel: "Cancel",
      action: "Discard my edits",
    },
    replace: {
      title: "Replace the newer version?",
      description: <>Your edits to {dialogPath} will replace the version that was saved while you were editing.</>,
      cancel: "Cancel",
      action: "Keep my edits",
    },
  }[dialog ?? "leave"];
  const toggleLabel = treeShown ? "Hide files" : "Show files";
  const saveLabel =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
      ? "Save (⌘S)"
      : "Save (Ctrl+S)";
  const refreshButton = (label: string) => (
    <Button variant="outline" size="sm" onClick={refresh}>
      {label}
    </Button>
  );
  function body(tree: CodeTreeResponse) {
    const file = state.file;
    if (detachedEdits && file?.kind !== "text") return null;
    if (state.status === "loading") return <CodeEditorSkeleton />;
    if (state.status === "error")
      return state.error ? (
        <CodeViewState
          icon={CircleAlert}
          title="Couldn't open this file"
          description={state.error}
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => void readFile(state.path!, tree.project, "open")}
            >
              Try again
            </Button>
          }
        />
      ) : (
        <CodeViewState
          icon={FileQuestion}
          title="This file no longer exists"
          description="It may have been moved or deleted."
          action={refreshButton("Refresh files")}
        />
      );
    if (showEdits && heldDraft && file?.kind === "text") {
      const copyEditedFile = async () => {
        try {
          await navigator.clipboard.writeText(heldDraft.content);
          toast.success("Copied the edited file");
        } catch (error) {
          if (error instanceof Error) toast.error(error.message);
        }
      };
      return (
        <div className="flex h-full min-h-0 flex-col">
          <div className="flex flex-wrap items-center gap-3 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
            <span><span className="text-red-600 dark:text-red-400">−</span> Saved version</span>
            <span><span className="text-emerald-600 dark:text-emerald-400">+</span> Your unsaved edits</span>
            <Button className="ml-auto" size="xs" variant="ghost" onClick={copyEditedFile}><Copy /> Copy edited file</Button>
          </div>
          <div className="min-h-0 flex-1"><CodeDiffView latest={file.content} mine={heldDraft.content} /></div>
        </div>
      );
    }
    if (state.comparing) {
      const latest = state.comparing.latest;
      return (
        <div className="flex h-full min-h-0 flex-col">
          <Banner
            icon={GitCompareArrows}
            tone="warning"
            iconColor="text-amber-600 dark:text-amber-400"
            title="Compare versions"
            body={
              <span className="flex flex-wrap gap-3">
                <span><span className="text-red-600 dark:text-red-400">−</span> Newer saved version</span>
                <span><span className="text-emerald-600 dark:text-emerald-400">+</span> Your edits</span>
              </span>
            }
            actions={
              <>
                <Button
                  size="sm"
                  disabled={!canSave || state.saving}
                  onClick={() => void save(latest)}
                >
                  Keep my edits
                </Button>
                <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setDialog("latest")}>
                  Keep newer version
                </Button>
                <Button size="sm" variant="ghost" className="ml-auto" onClick={() => dispatch({ type: "compare_close" })}>
                  Back to editing
                </Button>
              </>
            }
          />
          <div className="min-h-0 flex-1">
            <CodeDiffView latest={latest.content} mine={state.draft} />
          </div>
        </div>
      );
    }
    if (!file)
      return (
        <CodeViewState
          icon={FileCode2}
          title="Select a file"
          description="Choose a file to see its code."
          action={
            !treeShown && (
              <Button variant="outline" size="sm" onClick={() => setTreePreference(true)}>
                Show files
              </Button>
            )
          }
        />
      );
    if (file.kind === "text")
      return (
        <CodeEditor
          path={file.path}
          value={state.draft}
          readOnly={!tree.canEdit || !editMode || detachedEdits}
          onBlockedEdit={gate && !detachedEdits ? blockedEdit : undefined}
          onChange={(text) => {
            if (!tree.canEdit || !editMode || detachedEdits) return;
            if (text === state.baseContent) clearDraft();
            dispatch({ type: "edit", text });
          }}
          onSave={() => void save()}
        />
      );
    if (file.kind === "symlink")
      return (
        <CodeViewState
          icon={Link2}
          title="This is a link to another file"
          description="Links can't be opened here."
        />
      );
    return <CodeFilePreview key={file.path} file={file} rawUrl={codeRawFileUrl(workspaceId, tree.project.id, file.path, { byId: true })} />;
  }

  function banners() {
    const problem = state.problem;
    return (
      <>
        {gate && heldDraft && state.file?.kind === "text" && (
          <Banner icon={History} title={`Unsaved edits to ${filename}`} body={heldEditsBody(gate)} actions={<>
            {gate.canManageBilling && <Button size="sm" onClick={event => gate.editAccess === "plan" ? seePlans(event.currentTarget) : fixPayment()}>
              {billingActionLabel(gate.editAccess)}
            </Button>}
            {onRequestChange && <Button size="sm" variant={gate.canManageBilling ? "outline" : "default"}
              onClick={() => onRequestChange(buildApplyEditsDraft({ path: state.file!.path, appName, projectName: tree!.project.name, saved: state.baseContent, edited: heldDraft.content }))}>
              Ask camelCode to make them
            </Button>}
            <Button size="sm" variant="outline" aria-pressed={showEdits} onClick={() => setShowEdits(!showEdits)}>
              {showEdits ? "Hide edits" : "Show edits"}
            </Button>
            <Button ref={discardHeldButton} size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => setDialog("discardHeld")}>Discard edits</Button>
          </>} />
        )}
        {state.restoredDraft && state.problem?.kind !== "conflict" && (
          <Banner
            icon={History}
            body="Restored your unsaved changes from earlier."
            actions={
              <Button size="sm" variant="ghost" disabled={state.saving} onClick={() => setDialog("discard")}>
                Discard
              </Button>
            }
            onDismiss={() => dispatch({ type: "dismiss_restored" })}
          />
        )}
        {problem?.kind === "conflict" && !state.comparing && (
          <Banner
            icon={TriangleAlert}
            tone="warning"
            iconColor="text-amber-600 dark:text-amber-400"
            title="This file changed while you were editing"
            body="A newer version was saved, usually by camelCode working in a chat. Keeping your edits replaces it; keeping the newer version discards your edits."
            actions={
              <>
                <Button
                  size="sm"
                  disabled={state.saving}
                  onClick={() => void reviewConflict("compare")}
                >
                  Compare
                </Button>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button size="sm" variant="outline" disabled={!canSave || state.saving} onClick={() => setDialog("replace")}>
                      Keep my edits
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Replace the newer version with your edits</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" disabled={state.saving} onClick={() => setDialog("latest")}>
                      Keep newer version
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Discard your edits</TooltipContent>
                </Tooltip>
              </>
            }
          />
        )}
        {(problem?.kind === "deleted" || problem?.kind === "project_changed") && (
          <Banner
            icon={CircleAlert}
            tone="error"
            title={problem.kind === "project_changed" ? "Couldn't save your changes" : "This file was deleted while you were editing"}
            body={problem.kind === "project_changed" ? problem.message : "Your edits can't be saved here. Copy them if you want to keep them."}
            actions={
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(state.draft);
                    toast.success("Copied your edits");
                  } catch (error) {
                    if (error instanceof Error) toast.error(error.message);
                  }
                }}
              >
                Copy my edits
              </Button>
            }
          />
        )}
        {problem?.kind === "save_error" && (
          <Banner
            icon={CircleAlert}
            tone="error"
            title="Couldn't save your changes"
            body={problem.message}
            actions={
              problem.retryable && (
                <Button size="sm" variant="outline" disabled={!canSave || state.saving} onClick={() => void save()}>
                  Try again
                </Button>
              )
            }
          />
        )}
      </>
    );
  }

  return (
    <div ref={root} className="relative flex h-full min-h-0 w-full flex-col bg-background text-foreground">
      <span className="sr-only" role="status" aria-live="polite">{announcement}</span>
      {tree && savedPaths.length > 0 && deployBar !== "dismissed" && !state.comparing && (
        <ProjectSaveBar
          count={savedPaths.length}
          unsavedFile={state.dirty || conflict || targetGone ? filename : undefined}
          conflict={conflict}
          messageAdded={deployBar === "message_added"}
          layout={layout}
          onDeploy={onRequestDeploy ? requestDeployment : undefined}
          onDismiss={() => setDeployBar("dismissed")}
        />
      )}
      {treeError ? (
        <div className="flex-1">
          {treeError === "ambiguous" ? (
            <CodeViewState
              icon={CircleAlert}
              title="Couldn't open this project's code"
              description="More than one project matches this name."
            />
          ) : treeError === "unavailable" ? (
            <CodeViewState
              icon={FolderX}
              title="Project source unavailable"
              description="This project uses older storage. Contact support to check whether its source can be recovered."
            />
          ) : treeError === "missing" ? (
            <CodeViewState
              icon={FolderX}
              title="Project not found"
              description={appName ? "This app’s linked project could not be found in this workspace. Contact support to check recovery options." : "It may have been deleted or renamed."}
            />
          ) : (
            <CodeViewState
              icon={CircleAlert}
              title="Couldn't load the files"
              description={codeLoadError}
              action={refreshButton("Try again")}
            />
          )}
        </div>
      ) : !tree ? (
        <ProjectCodeViewSkeleton layout={layout} />
      ) : !tree.entries.length && !state.path ? (
        <div className="flex-1">
          <CodeViewState
            icon={FolderOpen}
            title="No files yet"
            description="When camelCode builds this project, its code will appear here."
            action={layout === "page" && onRequestChat && (
              <Button variant="outline" size="sm" onClick={onRequestChat}>Chat about this app</Button>
            )}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          {narrow && treeShown && (
            <div
              aria-hidden="true"
              className="absolute inset-0 z-10 bg-background/70 backdrop-blur-[1px]"
              onClick={() => setTreePreference(false)}
            />
          )}
          <div
            className={cn(
              narrow
                ? "absolute inset-y-0 left-0 z-20 flex w-64 flex-col border-r border-border bg-background shadow-xl"
                : "flex w-52 shrink-0 flex-col border-r border-border bg-muted/20",
              !narrow && layout === "page" && "w-64",
              !treeShown && "hidden",
            )}
          >
            <CodeFileTree
              entries={tree.entries}
              selected={state.path}
              dirty={state.dirty}
              onSelect={select}
              onClose={narrow ? () => setTreePreference(false) : undefined}
              truncated={tree.truncated}
              archiveUrl={codeArchiveUrl(workspaceId, tree.project.id, { byId: true })}
            />
          </div>
          <div className="@container/editor flex min-w-0 flex-1 flex-col">
            <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-2">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size={narrow ? "sm" : "icon-sm"}
                    aria-label={narrow ? "Files" : toggleLabel}
                    aria-expanded={treeShown}
                    onClick={() => setTreePreference(!treeShown)}
                  >
                    {treeShown ? <PanelLeftClose /> : <PanelLeftOpen />}
                    {narrow && "Files"}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" align="start">{toggleLabel}</TooltipContent>
              </Tooltip>
              <div className="flex min-w-0 flex-1 items-center font-mono text-xs" title={displayedPath || undefined}>
                {segments.length > 1 && (
                  <span className="min-w-0 shrink truncate text-muted-foreground [direction:rtl]">
                    <bdi dir="ltr">
                      {segments.slice(0, -1).map((segment, i) => (
                        <Fragment key={i}>
                          {i > 0 && <span className="mx-1 text-muted-foreground/50">/</span>}
                          {segment}
                        </Fragment>
                      ))}
                      <span className="mx-1 text-muted-foreground/50">/</span>
                    </bdi>
                  </span>
                )}
                {segments.length > 0 && (
                  <span className="min-w-0 max-w-full shrink-0 truncate text-foreground">{segments[segments.length - 1]}</span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {state.justUpdated && <span className="text-xs text-muted-foreground">Updated just now</span>}
                {state.file?.kind === "text" && (
                  <CodeEditAccess
                    editAccess={tree.editAccess}
                    canManageBilling={tree.canManageBilling}
                    upgradeBillingMode={tree.upgradeBillingMode}
                    open={popoverOpen}
                    typingTarget={typingTarget}
                    onOpenChange={open => {
                      if (open) setTypingTarget(null);
                      setPopoverOpen(open);
                    }}
                    onSeePlans={seePlans}
                    onFixPayment={fixPayment}
                    onAskCamelCode={onRequestChange ? () => onRequestChange(buildChangeRequestDraft({
                      path: state.file!.path, appName, projectName: tree.project.name,
                    })) : null}
                  />
                )}
                {state.file?.kind === "text" && tree.canEdit && !state.dirty && !conflict && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant={editMode ? "ghost" : "outline"}
                        size="sm"
                        aria-pressed={editMode}
                        disabled={state.saving}
                        className={editMode ? "bg-muted text-foreground" : undefined}
                        onClick={toggleEditing}
                      >
                        <Pencil /> {editMode ? "Editing" : "Edit"}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom" align="end">
                      {editMode ? "Stop editing" : "Changes are saved to the project. The live app only changes when camelCode deploys it."}
                    </TooltipContent>
                  </Tooltip>
                )}
                {conflict ? (
                  <span className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400">
                    <span className="size-1.5 rounded-full bg-amber-500" />Needs review
                  </span>
                ) : state.dirty && (
                  <>
                    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <span className="size-1.5 rounded-full bg-amber-500" />
                      <span className="sr-only @min-[300px]/editor:not-sr-only">Unsaved</span>
                    </span>
                    <Button variant="ghost" disabled={state.saving} onClick={() => setDialog("discard")}>
                      Discard
                    </Button>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          disabled={!canSave || state.saving || targetGone}
                          onClick={() => void save()}
                        >
                          {state.saving ? (
                            <>
                              <Loader2 className="animate-spin" />
                              Saving…
                            </>
                          ) : (
                            "Save"
                          )}
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom" align="end">{saveLabel}</TooltipContent>
                    </Tooltip>
                  </>
                )}
              </div>
            </div>
            {banners()}
            <div className="relative min-h-0 flex-1">{body(tree)}</div>
          </div>
        </div>
      )}
      <AlertDialog
        open={!!dialog}
        onOpenChange={(open) => {
          if (!open) resolveDialog(false);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={event => {
          if (returnFocusOnClose.current?.isConnected) {
            event.preventDefault();
            returnFocusOnClose.current.focus();
          }
          returnFocusOnClose.current = null;
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>{dialogCopy.title}</AlertDialogTitle>
            <AlertDialogDescription>{dialogCopy.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{dialogCopy.cancel}</AlertDialogCancel>
            <AlertDialogAction variant={dialog === "replace" ? "default" : "destructive"} disabled={state.saving || (dialog === "replace" && !canSave)} onClick={() => resolveDialog(true)}>
              {dialogCopy.action}
            </AlertDialogAction>
            {canSaveAndContinue && (
              <AlertDialogAction
                disabled={state.saving}
                onClick={(event) => {
                  event.preventDefault();
                  void saveAndContinue();
                }}
              >
                Save and continue
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export function ProjectCodeView(props: ProjectCodeViewProps) {
  const userId = useOptionalAuthData()?.user?.id;
  const previousUser = useRef(userId);
  useLayoutEffect(() => {
    if (previousUser.current !== userId) clearLocalCodeDrafts();
    previousUser.current = userId;
  }, [userId]);

  const { workspaceId, projectRef, refIsProjectId, initialPath } = props;
  const sessionKey = JSON.stringify({ userId, workspaceId, projectRef, refIsProjectId, initialPath });
  return <ProjectCodeSession key={sessionKey} userId={userId} {...props} />;
}
export default ProjectCodeView;
