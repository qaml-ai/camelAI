import { DurableObject } from "cloudflare:workers";
import { mapWithConcurrency } from "../../../src/lib/map-with-concurrency";
import { exportCursor, readExportCursor, exportLimit, exportTableExists, pickExport, safeExportKey } from "./org-export.js";
import { Workspace, type FileInfo } from "@cloudflare/shell";
import {
  PROJECT_CODE_ARCHIVE_MAX_BYTES,
  PROJECT_CODE_ARCHIVE_MAX_FILES,
  PROJECT_CODE_MAX_FILE_BYTES,
  PROJECT_CODE_TREE_LIMIT,
  PROJECT_CODE_TREE_MAX_LIMIT,
  isProjectCodeArchiveIgnored,
  parseProjectCodePath,
  validateProjectCodeContent,
  sha256HexOfBytes,
  type ProjectCodeArchiveResult,
  type ProjectCodeReadResult,
  type ProjectCodeTreeEntry,
  type ProjectCodeWriteInput,
  type ProjectCodeWriteResult,
} from "./project-code-access";
import { createZipStream, type ZipStreamEntry } from "./zip-stream";
import { normalizeGlobalProjectId } from "./project-vm-protocol.js";
import { normalizeWorkspacePath } from "./workspace-path";
import { isNotebookPath, normalizeNotebookJson } from "./notebook-normalize";
import {
  applyTextEdits,
  generateTextEditDetails,
  type TextEdit,
  type TextEditDetails,
} from "./text-edit";

const DEFAULT_INLINE_THRESHOLD = 1_500_000;
const CODE_ARCHIVE_LEASE_MS = 10 * 60_000;

class FileBackingKeyOutsideExportScope extends Error {}

type StoredFileRow = {
  type: string; storage_backend: string; r2_key: string | null; size: number;
  path: string; content_encoding: string; mime_type: string;
};

type ArchiveFile = Pick<FileInfo, "path" | "updatedAt">;
type ProjectIdentity = { createdAt: string } | { deleted: true; createdAt?: string };
const PROJECT_IDENTITY_KEY = "project-identity:v1";

/**
 * The @cloudflare/shell Workspace store (v0.3.7) namespaces its SQLite table
 * and R2 object keys. We construct it with no `namespace`, so it defaults to
 * "default": rows live in `cf_workspace_default` and each spilled file's R2
 * key is `${r2Prefix}/default${normalizedPath}` (see Workspace.r2Key). The
 * large-file adopt path (`adoptR2FileInto`) replicates that exact key + row
 * shape so the store reads adopted objects back through its own unmodified
 * code. If this dependency's namespace default or `r2Key` formula ever
 * changes, update these constants and `adoptR2FileInto` together.
 */
const WORKSPACE_STORE_NAMESPACE = "default";
const WORKSPACE_STORE_TABLE = `cf_workspace_${WORKSPACE_STORE_NAMESPACE}`;

export interface WorkspaceFilesystemEnv {
  WORKSPACE_FS: DurableObjectNamespace<WorkspaceFilesystemDO>;
  R2_BUCKET: R2Bucket;
  ARTIFACTS?: ArtifactsBinding;
  CF_ACCOUNT_ID?: string;
  ARTIFACTS_NAMESPACE?: string;
}

export interface WorkspaceReadFileResponse {
  success: boolean;
  content?: string;
  size?: number;
  isBinary?: boolean;
  encoding?: "utf8" | "base64";
  mimeType?: string;
  error?: string;
  code?: string;
}

export interface WorkspaceReadFileStreamResponse {
  success: boolean;
  stream?: ReadableStream<Uint8Array>;
  size?: number;
  mimeType?: string;
  error?: string;
  code?: string;
}

export interface WorkspaceWriteResponse {
  success: boolean;
  error?: string;
  code?: string;
}

export interface WorkspaceEditFileResponse extends WorkspaceWriteResponse, Partial<TextEditDetails> {
  before?: string;
  after?: string;
  replacementCount?: number;
  usedFuzzyMatch?: boolean;
  notice?: string;
}

export interface WorkspaceAdoptR2FileResponse {
  success: boolean;
  /** Bytes actually stored in R2 (authoritative object size). */
  size?: number;
  error?: string;
  code?: string;
}

export interface WorkspaceExistsResponse {
  exists: boolean;
  isFile?: boolean;
  isDirectory?: boolean;
  size?: number;
  mimeType?: string;
}

export interface WorkspaceListEntry {
  name: string;
  type: "file" | "directory";
  size: number;
  modifiedAt: string;
  relativePath: string;
  absolutePath: string;
  mimeType?: string;
}

export interface WorkspaceListResponse {
  success: boolean;
  files: WorkspaceListEntry[];
  count: number;
  path: string;
  timestamp?: string;
  error?: string;
}

export interface WorkspaceProject {
  id: string;
  name: string;
  description: string;
  defaultVmId: string;
  backend: "do-r2";
  kind?: "project" | "clone";
  clonedFromProjectId?: string;
  cloneSource?: WorkspaceProjectCloneSource;
  clones?: WorkspaceProjectCloneSummary[];
  cloneCount?: number;
  artifactRemoteProjectId?: string;
  artifactRepoName?: string;
  artifactRepoId?: string;
  artifactRemote?: string;
  artifactDefaultBranch?: string;
  artifactStatus?: "ready" | "creating" | "importing" | "forking" | "error";
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceProjectCloneSource {
  id: string;
  name: string;
  description: string;
}

export interface WorkspaceProjectCloneSummary {
  id: string;
  name: string;
  description: string;
  defaultVmId: string;
  backend: "do-r2";
  clonedFromProjectId: string;
  artifactRemote?: string;
  artifactStatus?: WorkspaceProject["artifactStatus"];
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceFilesystemLike {
  exists(path: string): Promise<WorkspaceExistsResponse>;
  readFile(path: string): Promise<WorkspaceReadFileResponse>;
  readFileStream(path: string): Promise<WorkspaceReadFileStreamResponse>;
  writeFile(path: string, content: string): Promise<WorkspaceWriteResponse>;
  writeBinaryFile(path: string, base64Content: string): Promise<WorkspaceWriteResponse>;
  listFiles(
    path: string,
    options?: { recursive?: boolean; includeHidden?: boolean; limit?: number },
  ): Promise<WorkspaceListResponse>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<WorkspaceWriteResponse>;
  deleteFile(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<WorkspaceWriteResponse>;
  listProjects(): Promise<WorkspaceProject[]>;
  listProjectsForMigrationReset(): Promise<WorkspaceProject[]>;
  getProject(projectId: unknown): Promise<WorkspaceProject | null>;
  getProjectByName(project: unknown): Promise<WorkspaceProject | null>;
  deleteProjectsForWorkspace(workspaceId?: unknown): Promise<{ deleted: WorkspaceProject[]; retained: WorkspaceProject[] }>;
  removeProjects(projectIds: string[]): Promise<{ deleted: WorkspaceProject[]; retained: WorkspaceProject[] }>;
  createProject(input?: {
    id?: unknown;
    name?: unknown;
    description?: unknown;
  }): Promise<WorkspaceProject>;
  setProjectDescription(input?: { project?: unknown; projectId?: unknown; description?: unknown }): Promise<WorkspaceProject>;
  cloneProject(input?: {
    sourceProject?: unknown;
    sourceProjectId?: unknown;
    id?: unknown;
    name?: unknown;
    description?: unknown;
  }): Promise<WorkspaceProject>;
  mintProjectArtifactToken(
    projectId: unknown,
    scope?: "read" | "write",
    ttlSeconds?: number,
  ): Promise<ProjectArtifactToken>;
}

export type WorkspaceFileStoreLike = Pick<WorkspaceFilesystemLike,
  | "exists"
  | "readFile"
  | "readFileStream"
  | "writeFile"
  | "writeBinaryFile"
  | "listFiles"
  | "mkdir"
  | "deleteFile"
> & {
  editTextFile?: (path: string, edits: TextEdit[]) => Promise<WorkspaceEditFileResponse>;
  /**
   * Stream a file directly into the project store's R2 backing without
   * materializing the payload in a Worker or Durable Object isolate.
   * ProjectFilesystemClient provides this; it stays optional because generic
   * workspace-file consumers and lightweight test doubles do not persist
   * analysis artifacts.
   */
  adoptR2File?: (
    path: string,
    stream: ReadableStream<Uint8Array>,
    expectedSize: number,
    contentType?: string,
  ) => Promise<WorkspaceAdoptR2FileResponse>;
};

export interface ProjectArtifactToken {
  project: WorkspaceProject;
  token: string;
  expiresAt?: string | number;
  artifactRemote: string;
  artifactRemoteProjectId: string;
}

export interface ProjectSourceSnapshotEntry {
  path: string;
  size: number;
  sha256: string;
  blobKey: string;
}

export interface ProjectSourceSnapshot {
  id: string;
  createdAt: string;
  message?: string;
  fileCount: number;
  totalBytes: number;
  entries: ProjectSourceSnapshotEntry[];
}

const PROJECTS_KEY = "projects:v1";
const PROJECT_LAST_CREATED_AT_KEY = "project-last-created-at";
const PROJECT_SNAPSHOT_INDEX_KEY = "project-source-snapshots:v1";
const PROJECT_SNAPSHOT_PREFIX = "project-source-snapshot:";
const DEFAULT_PROJECT_VM_ID = "main";
const ARTIFACTS_DEFAULT_BRANCH = "main";
const ARTIFACTS_READY_TIMEOUT_MS = 30_000;
const ARTIFACTS_READY_POLL_MS = 1_000;
export const ARTIFACTS_VANITY_HOST = "artifacts.camelai.internal";
type CopiedSourceFile = { path: string; sha256: string };
type FileStoreScope = "workspace" | "project";

interface ArtifactsBinding {
  create(
    name: string,
    options?: {
      readOnly?: boolean;
      description?: string;
      setDefaultBranch?: string;
    },
  ): Promise<ArtifactsCreateRepoResult>;
  get(name: string): Promise<ArtifactsRepo>;
}

interface ArtifactsRepoInfo {
  id?: string;
  name: string;
  remote?: string;
  defaultBranch?: string;
  status?: "ready" | "creating" | "importing" | "forking";
}

interface ArtifactsCreateRepoResult extends ArtifactsRepoInfo {
  token?: string;
}

interface ArtifactsCreateTokenResult {
  plaintext: string;
  expiresAt?: string | number;
}

export interface ArtifactsRepo extends ArtifactsRepoInfo {
  createToken(scope?: "read" | "write", ttl?: number): Promise<ArtifactsCreateTokenResult>;
}

interface ReadyArtifactsRepoInfo extends ArtifactsRepoInfo {
  remote: string;
}

// Register each acquisition before yielding. Readers arriving after a writer wait
// on that writer, even while it is still waiting for earlier readers.
class FileMutationGate {
  private writer = Promise.resolve();
  private readonly readers = new Set<Promise<void>>();

  async run<T>(mode: "shared" | "exclusive", operation: () => Promise<T>): Promise<T> {
    const previous = mode === "exclusive" ? Promise.all([this.writer, ...this.readers]) : this.writer;
    const slot = Promise.withResolvers<void>();
    if (mode === "exclusive") this.writer = slot.promise;
    else this.readers.add(slot.promise);
    try {
      await previous;
      return await operation();
    } finally {
      this.readers.delete(slot.promise);
      slot.resolve();
    }
  }
}

export class WorkspaceFilesystemDO extends DurableObject<WorkspaceFilesystemEnv> {
  private workspaceFiles?: Workspace;
  private projectFiles?: Workspace;
  private readonly mutationGates = { workspace: new FileMutationGate(), project: new FileMutationGate() };
  private readonly pendingProjectCodeSaves = new Map<string, number>();
  private readonly fileMutationQueues = new Map<string, Promise<void>>();

  constructor(ctx: DurableObjectState, env: WorkspaceFilesystemEnv) {
    super(ctx, env);
  }

  private get workspace(): Workspace {
    this.workspaceFiles ??= this.createFileStore("workspace");
    return this.workspaceFiles;
  }

  private get projectWorkspace(): Workspace {
    this.projectFiles ??= this.createFileStore("project");
    return this.projectFiles;
  }

  private createFileStore(scope: FileStoreScope): Workspace {
    const durableId = this.ctx.id.toString();
    return new Workspace({
      sql: this.ctx.storage.sql,
      r2: this.env.R2_BUCKET,
      r2Prefix: fileStoreR2Prefix(scope, durableId),
      inlineThreshold: DEFAULT_INLINE_THRESHOLD,
      name: durableId,
    });
  }

  private async withFileMutationQueue<T>(
    scope: FileStoreScope,
    normalizedPath: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = `${scope}:${normalizedPath}`;
    return this.mutationGates[scope].run("shared", async () => {
      const previous = this.fileMutationQueues.get(key) ?? Promise.resolve();
      const current = Promise.withResolvers<void>();
      this.fileMutationQueues.set(key, current.promise);
      await previous;
      try {
        return await operation();
      } finally {
        current.resolve();
        if (this.fileMutationQueues.get(key) === current.promise) this.fileMutationQueues.delete(key);
      }
    });
  }

  async fetch(_request: Request): Promise<Response> {
    return new Response("Not found", { status: 404 });
  }

  async exists(path: string): Promise<WorkspaceExistsResponse> {
    return this.existsIn(this.workspace, path);
  }

  async projectExists(path: string): Promise<WorkspaceExistsResponse> {
    return this.existsIn(this.projectWorkspace, path);
  }

  private async existsIn(files: Workspace, path: string): Promise<WorkspaceExistsResponse> {
    const stat = await files.stat(normalizeWorkspacePath(path));
    if (!stat) return { exists: false };
    return {
      exists: true,
      isFile: stat.type === "file",
      isDirectory: stat.type === "directory",
      size: stat.size,
      mimeType: stat.mimeType,
    };
  }

  async readFile(path: string): Promise<WorkspaceReadFileResponse> {
    return this.readFileFrom(this.workspace, path);
  }

  async projectReadFile(path: string): Promise<WorkspaceReadFileResponse> {
    return this.readFileFrom(this.projectWorkspace, path);
  }

  private async readFileFrom(files: Workspace, path: string): Promise<WorkspaceReadFileResponse> {
    const normalizedPath = normalizeWorkspacePath(path);
    const bytes = await files.readFileBytes(normalizedPath);
    if (!bytes) {
      return { success: false, error: "File not found", code: "ENOENT" };
    }
    const stat = await files.stat(normalizedPath);
    const decoded = decodeMaybeText(bytes);
    return {
      success: true,
      content: decoded.content,
      size: bytes.byteLength,
      isBinary: decoded.isBinary,
      encoding: decoded.isBinary ? "base64" : "utf8",
      mimeType: stat?.mimeType,
    };
  }

  async readFileStream(path: string): Promise<WorkspaceReadFileStreamResponse> {
    return this.readFileStreamFrom(this.workspace, path);
  }

  async projectReadFileStream(path: string): Promise<WorkspaceReadFileStreamResponse> {
    return this.readFileStreamFrom(this.projectWorkspace, path);
  }

  private async readFileStreamFrom(files: Workspace, path: string): Promise<WorkspaceReadFileStreamResponse> {
    const normalizedPath = normalizeWorkspacePath(path);
    const stream = await files.readFileStream(normalizedPath);
    if (!stream) {
      return { success: false, error: "File not found", code: "ENOENT" };
    }
    const stat = await files.stat(normalizedPath);
    return {
      success: true,
      stream,
      size: stat?.size,
      mimeType: stat?.mimeType,
    };
  }

  async writeFile(path: string, content: string): Promise<WorkspaceWriteResponse> {
    const normalized = normalizeWorkspacePath(path);
    return this.withFileMutationQueue("workspace", normalized, () =>
      this.writeFileTo(this.workspace, normalized, content));
  }

  async projectWriteFile(path: string, content: string): Promise<WorkspaceWriteResponse> {
    const normalized = normalizeWorkspacePath(path);
    return this.withFileMutationQueue("project", normalized, () =>
      this.writeFileTo(this.projectWorkspace, normalized, content));
  }

  async projectWriteFileIfUnchanged(path: string, content: string, baseSha256: string | null): Promise<
    { success: true; written: boolean } | { success: false; code: "ECONFLICT" | "EWRITE"; error: string }
  > {
    const requested = normalizeWorkspacePath(path);
    const conflict = { success: false, code: "ECONFLICT", error: "File changed since it was read" } as const;
    const resolveTarget = async () => {
      let target = requested;
      const visited = new Set<string>();
      while ((await this.projectWorkspace.lstat(target))?.type === "symlink") {
        if (visited.size >= 40 || visited.has(target)) return null;
        visited.add(target);
        const link = await this.projectWorkspace.readlink(target);
        const parent = target.slice(0, target.lastIndexOf("/") + 1);
        // The store's own path rules: no `/workspace` alias for link targets.
        target = normalizeStoreLinkPath(link.startsWith("/") ? link : parent + link);
      }
      return target;
    };

    try {
      const target = await resolveTarget();
      if (target === null) return conflict;
      // Use the same queue as a Code view save of the file behind the link.
      return await this.withFileMutationQueue("project", target, async () => {
        if (await resolveTarget() !== target) return conflict;
        const stat = await this.#codePathStat(target);
        if (stat === "symlink" || (stat && stat.type !== "file")) return conflict;
        const current = stat ? await this.projectWorkspace.readFileBytes(target) : null;
        if (stat && !current) throw new Error("Could not read current file");
        const currentSha = current ? await sha256Hex(current) : null;
        const nextSha = await sha256Hex(new TextEncoder().encode(content));
        if (currentSha === nextSha) return { success: true, written: false };
        if (currentSha !== baseSha256) return conflict;
        await this.projectWorkspace.writeFile(target, content);
        return { success: true, written: true };
      });
    } catch (error) {
      return { success: false, code: "EWRITE", error: errorMessage(error) };
    }
  }

  private async writeFileTo(files: Workspace, path: string, content: string): Promise<WorkspaceWriteResponse> {
    try {
      await files.writeFile(path, content);
      return { success: true };
    } catch (error) {
      return { success: false, error: errorMessage(error), code: "EWRITE" };
    }
  }

  async writeBinaryFile(path: string, base64Content: string): Promise<WorkspaceWriteResponse> {
    const normalized = normalizeWorkspacePath(path);
    return this.withFileMutationQueue("workspace", normalized, () =>
      this.writeBinaryFileTo(this.workspace, normalized, base64Content));
  }

  async projectWriteBinaryFile(path: string, base64Content: string): Promise<WorkspaceWriteResponse> {
    const normalized = normalizeWorkspacePath(path);
    return this.withFileMutationQueue("project", normalized, () =>
      this.writeBinaryFileTo(this.projectWorkspace, normalized, base64Content));
  }

  private async writeBinaryFileTo(files: Workspace, path: string, base64Content: string): Promise<WorkspaceWriteResponse> {
    try {
      await files.writeFileBytes(
        path,
        base64ToBytes(base64Content),
      );
      return { success: true };
    } catch (error) {
      return { success: false, error: errorMessage(error), code: "EWRITE" };
    }
  }

  async editTextFile(path: string, edits: TextEdit[]): Promise<WorkspaceEditFileResponse> {
    const normalized = normalizeWorkspacePath(path);
    return this.withFileMutationQueue("workspace", normalized, () =>
      this.editTextFileIn(this.workspace, path, normalized, edits));
  }

  async projectEditTextFile(path: string, edits: TextEdit[]): Promise<WorkspaceEditFileResponse> {
    const normalized = normalizeWorkspacePath(path);
    return this.withFileMutationQueue("project", normalized, () =>
      this.editTextFileIn(this.projectWorkspace, path, normalized, edits));
  }

  private async editTextFileIn(
    files: Workspace,
    path: string,
    normalizedPath: string,
    edits: TextEdit[],
  ): Promise<WorkspaceEditFileResponse> {
    try {
      const bytes = await files.readFileBytes(normalizedPath);
      if (!bytes) return { success: false, error: `File not found: ${path}`, code: "ENOENT" };
      const decoded = decodeMaybeText(bytes);
      if (decoded.isBinary) {
        return { success: false, error: `Cannot edit binary file: ${path}`, code: "EBINARY" };
      }
      const applied = applyTextEdits(decoded.content, edits, path);
      let after = applied.after;
      let notice = "";
      if (isNotebookPath(path)) {
        try {
          const normalized = normalizeNotebookJson(after);
          after = normalized.content;
          if (normalized.changed) {
            notice = `Notebook normalized for nbformat: ${normalized.fixes.join("; ")}`;
          }
        } catch (afterError) {
          try {
            normalizeNotebookJson(applied.before);
          } catch {
            const message = afterError instanceof Error ? afterError.message : String(afterError);
            notice = `Notebook is still structurally invalid after this edit: ${message}`;
          }
          if (!notice) throw afterError;
        }
      }
      const details = after === applied.after
        ? applied
        : generateTextEditDetails(path, applied.before, after);
      await files.writeFile(normalizedPath, after);
      return {
        success: true,
        before: applied.before,
        after,
        replacementCount: edits.length,
        usedFuzzyMatch: applied.usedFuzzyMatch,
        diff: details.diff,
        patch: details.patch,
        firstChangedLine: details.firstChangedLine,
        notice,
      };
    } catch (error) {
      return { success: false, error: errorMessage(error), code: "EEDIT" };
    }
  }

  /**
   * Adopt a large file into the project store by streaming it straight into R2
   * and registering the store's spilled-file metadata row — never buffering the
   * payload in DO memory. This is the only path that supports files larger than
   * an RPC/base64 payload can carry (writeBinaryFile whole-buffers + inflates
   * base64, so it caps well below 32 MiB). The bytes flow VM -> R2 through the
   * migrator's RPC-passed ReadableStream; here we only add the SQL row.
   */
  async projectAdoptR2File(
    path: string,
    stream: ReadableStream<Uint8Array>,
    expectedSize: number,
    contentType?: string,
  ): Promise<WorkspaceAdoptR2FileResponse> {
    const normalized = normalizeWorkspacePath(path);
    return this.withFileMutationQueue("project", normalized, () =>
      this.adoptR2FileInto(this.projectWorkspace, "project", normalized, stream, expectedSize, contentType));
  }

  private async adoptR2FileInto(
    store: Workspace,
    scope: FileStoreScope,
    normalized: string,
    stream: ReadableStream<Uint8Array>,
    expectedSize: number,
    contentType?: string,
  ): Promise<WorkspaceAdoptR2FileResponse> {
    if (normalized === "/") {
      return { success: false, error: "Cannot adopt an R2 object as the root directory", code: "EISDIR" };
    }
    if (!this.env.R2_BUCKET) {
      return { success: false, error: "R2 bucket is not configured", code: "ENOR2" };
    }
    const mimeType = normalizeContentType(contentType);
    const lastSlash = normalized.lastIndexOf("/");
    const parentPath = lastSlash === 0 ? "/" : normalized.slice(0, lastSlash);
    const name = normalized.slice(lastSlash + 1);
    const key = `${fileStoreR2Prefix(scope, this.ctx.id.toString())}/${WORKSPACE_STORE_NAMESPACE}${normalized}`;
    try {
      // Materialize the store's table + ancestor directory rows using the
      // store's own logic (this also runs its lazy ensureInit). We then insert
      // the file row directly so the GB payload is never held in memory.
      if (parentPath === "/") {
        await store.stat("/");
      } else {
        await store.mkdir(parentPath, { recursive: true });
      }

      const sql = this.ctx.storage.sql;
      const existing = sql
        .exec(`SELECT storage_backend, r2_key FROM ${WORKSPACE_STORE_TABLE} WHERE path = ?`, normalized)
        .toArray()[0] as { storage_backend?: string; r2_key?: string } | undefined;

      if (!Number.isFinite(expectedSize) || expectedSize < 0 || Math.floor(expectedSize) !== expectedSize) {
        return { success: false, error: `Adopting a file requires its exact byte size; got ${expectedSize}`, code: "ESIZE" };
      }
      const measured = await streamToR2(this.env.R2_BUCKET, key, stream, mimeType, expectedSize);
      if (Number.isFinite(expectedSize) && expectedSize >= 0 && measured.size !== expectedSize) {
        await this.env.R2_BUCKET.delete(key).catch(() => {});
        return {
          success: false,
          error: `Adopted object size ${measured.size} does not match the reported source size ${expectedSize}`,
          code: "ESIZE",
        };
      }

      // Drop a previously-spilled object if this path used a different key.
      if (existing?.storage_backend === "r2" && existing.r2_key && existing.r2_key !== key) {
        await this.env.R2_BUCKET.delete(existing.r2_key).catch(() => {});
      }

      const now = Math.floor(Date.now() / 1000);
      try {
        sql.exec(
          `INSERT INTO ${WORKSPACE_STORE_TABLE}
              (path, parent_path, name, type, mime_type, size,
               storage_backend, r2_key, content_encoding, content, created_at, modified_at)
            VALUES (?, ?, ?, 'file', ?, ?, 'r2', ?, 'base64', NULL, ?, ?)
            ON CONFLICT(path) DO UPDATE SET
              mime_type         = excluded.mime_type,
              size              = excluded.size,
              storage_backend   = 'r2',
              r2_key            = excluded.r2_key,
              content_encoding  = 'base64',
              content           = NULL,
              modified_at       = excluded.modified_at`,
          normalized,
          parentPath,
          name,
          mimeType,
          measured.size,
          key,
          now,
          now,
        );
      } catch (sqlError) {
        await this.env.R2_BUCKET.delete(key).catch(() => {});
        throw sqlError;
      }

      return { success: true, size: measured.size };
    } catch (error) {
      return { success: false, error: errorMessage(error), code: "EADOPT" };
    }
  }

  /**
   * The project file store's R2 location, for out-of-band bulk migration:
   * upload objects to `${r2Prefix}/${namespace}${path}` (path starts with
   * "/"), then call projectRegisterUploadedR2Objects to create the rows.
   */
  projectFileStoreInfo(): { r2Prefix: string; namespace: string } {
    return {
      r2Prefix: fileStoreR2Prefix("project", this.ctx.id.toString()),
      namespace: WORKSPACE_STORE_NAMESPACE,
    };
  }

  /**
   * Register R2 objects that were bulk-uploaded directly to this project
   * store's final keys (see projectFileStoreInfo). Pure metadata: lists the
   * store's R2 prefix and upserts a spilled-file row per object — no object
   * bytes move. Paginated; loop with the returned cursor until done. Sizes
   * come from R2's listing, so a row always matches its stored object.
   */
  async projectRegisterUploadedR2Objects(
    input: { cursor?: string; limit?: number } = {},
  ): Promise<{ success: boolean; registered: number; cursor: string | null; done: boolean; error?: string }> {
    return this.mutationGates.project.run("exclusive", () => this.#registerUploadedR2Objects(input));
  }

  async #registerUploadedR2Objects(input: { cursor?: string; limit?: number }) {
    if (!this.env.R2_BUCKET) {
      return { success: false, registered: 0, cursor: null, done: false, error: "R2 bucket is not configured" };
    }
    const keyPrefix = `${fileStoreR2Prefix("project", this.ctx.id.toString())}/${WORKSPACE_STORE_NAMESPACE}`;
    const limit = Math.min(Math.max(input.limit ?? 1000, 1), 1000);
    try {
      // Materialize the store table + root via the store's own init logic.
      await this.projectWorkspace.stat("/");
      const listing = await this.env.R2_BUCKET.list({
        prefix: `${keyPrefix}/`,
        cursor: input.cursor,
        limit,
        include: ["httpMetadata"],
      });
      const sql = this.ctx.storage.sql;
      const ensuredDirs = new Set<string>(["/"]);
      let registered = 0;
      for (const object of listing.objects) {
        const path = normalizeWorkspacePath(object.key.slice(keyPrefix.length));
        if (path === "/") continue;
        const lastSlash = path.lastIndexOf("/");
        const parentPath = lastSlash === 0 ? "/" : path.slice(0, lastSlash);
        const name = path.slice(lastSlash + 1);
        if (!ensuredDirs.has(parentPath)) {
          await this.projectWorkspace.mkdir(parentPath, { recursive: true });
          ensuredDirs.add(parentPath);
        }
        const now = Math.floor(Date.now() / 1000);
        sql.exec(
          `INSERT INTO ${WORKSPACE_STORE_TABLE}
              (path, parent_path, name, type, mime_type, size,
               storage_backend, r2_key, content_encoding, content, created_at, modified_at)
            VALUES (?, ?, ?, 'file', ?, ?, 'r2', ?, 'base64', NULL, ?, ?)
            ON CONFLICT(path) DO UPDATE SET
              mime_type         = excluded.mime_type,
              size              = excluded.size,
              storage_backend   = 'r2',
              r2_key            = excluded.r2_key,
              content_encoding  = 'base64',
              content           = NULL,
              modified_at       = excluded.modified_at`,
          path,
          parentPath,
          name,
          normalizeContentType(object.httpMetadata?.contentType),
          object.size,
          object.key,
          now,
          now,
        );
        registered += 1;
      }
      return {
        success: true,
        registered,
        cursor: listing.truncated ? listing.cursor : null,
        done: !listing.truncated,
      };
    } catch (error) {
      return { success: false, registered: 0, cursor: input.cursor ?? null, done: false, error: errorMessage(error) };
    }
  }

  async listFiles(
    path: string,
    options: { recursive?: boolean; includeHidden?: boolean; limit?: number } = {},
  ): Promise<WorkspaceListResponse> {
    return this.listFilesFrom(this.workspace, path, options);
  }

  async projectListFiles(
    path: string,
    options: { recursive?: boolean; includeHidden?: boolean; limit?: number } = {},
  ): Promise<WorkspaceListResponse> {
    return this.listFilesFrom(this.projectWorkspace, path, options);
  }

  private async listFilesFrom(
    filesStore: Workspace,
    path: string,
    options: { recursive?: boolean; includeHidden?: boolean; limit?: number } = {},
  ): Promise<WorkspaceListResponse> {
    const root = normalizeWorkspacePath(path);
    const includeHidden = options.includeHidden === true;
    const limit = Math.max(1, Math.min(50_000, Math.floor(options.limit ?? 10_000)));

    try {
      const stat = await filesStore.stat(root);
      if (!stat) throw new Error(`Path not found: ${root}`);
      const files: WorkspaceListEntry[] = [];
      if (stat.type === "file") {
        files.push(toListEntry(stat, root, root));
      } else {
        await this.collectEntries(filesStore, root, root, files, {
          recursive: options.recursive === true,
          includeHidden,
          limit,
        });
      }
      return {
        success: true,
        files,
        count: files.length,
        path: root,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      return {
        success: false,
        files: [],
        count: 0,
        path: root,
        error: errorMessage(error),
      };
    }
  }

  async mkdir(path: string, options: { recursive?: boolean } = {}): Promise<WorkspaceWriteResponse> {
    const normalized = normalizeWorkspacePath(path);
    return this.withFileMutationQueue("workspace", normalized, () => this.mkdirIn(this.workspace, normalized, options));
  }

  async projectMkdir(path: string, options: { recursive?: boolean } = {}): Promise<WorkspaceWriteResponse> {
    const normalized = normalizeWorkspacePath(path);
    return this.withFileMutationQueue("project", normalized, () => this.mkdirIn(this.projectWorkspace, normalized, options));
  }

  private async mkdirIn(files: Workspace, path: string, options: { recursive?: boolean } = {}): Promise<WorkspaceWriteResponse> {
    try {
      await files.mkdir(path, { recursive: options.recursive === true });
      return { success: true };
    } catch (error) {
      return { success: false, error: errorMessage(error), code: "EMKDIR" };
    }
  }

  async deleteFile(
    path: string,
    options: { recursive?: boolean; force?: boolean } = {},
  ): Promise<WorkspaceWriteResponse> {
    return this.deleteFileFrom("workspace", this.workspace, normalizeWorkspacePath(path), options);
  }

  async projectDeleteFile(
    path: string,
    options: { recursive?: boolean; force?: boolean } = {},
  ): Promise<WorkspaceWriteResponse> {
    return this.deleteFileFrom("project", this.projectWorkspace, normalizeWorkspacePath(path), options);
  }

  deleteFilesIfUnchanged(files: CopiedSourceFile[], directories: string[] = []) {
    return this.#deleteCopiedSources("workspace", this.workspace, files, directories);
  }

  projectDeleteFilesIfUnchanged(files: CopiedSourceFile[], directories: string[] = []) {
    return this.#deleteCopiedSources("project", this.projectWorkspace, files, directories);
  }

  async #deleteCopiedSources(scope: FileStoreScope, store: Workspace, files: CopiedSourceFile[], directories: string[]) {
    const keptChanged: string[] = [];
    const keptDirectories: string[] = [];
    const links: CopiedSourceFile[] = [];
    const others: CopiedSourceFile[] = [];
    for (const file of files) {
      const path = normalizeWorkspacePath(file.path);
      const batch = (await store.lstat(path))?.type === "symlink" ? links : others;
      batch.push({ path, sha256: file.sha256 });
    }
    const matchesCopy = async (target: FileInfo | null, sha256: string) => {
      const current = target?.type === "file" ? await this.#readStoredFileStream(target.path, scope) : null;
      return current !== null && await sha256Stream(current.stream) === sha256;
    };
    if (links.length) {
      await this.mutationGates[scope].run("exclusive", async () => {
        // A link can resolve through another copied link. Verify the whole chain before unlinking any row.
        const verified = new Set<string>();
        for (const { path, sha256 } of links) {
          const matches = await store.stat(path).then(target => matchesCopy(target, sha256)).catch(() => false);
          if (matches) verified.add(path);
          else keptChanged.push(path);
        }
        for (const path of verified) await store.rm(path);
      });
    }
    for (const { path, sha256 } of others) {
      await this.withFileMutationQueue(scope, path, async () => {
        const stat = await store.lstat(path);
        if (!stat) return;
        if (!await matchesCopy(stat, sha256)) {
          keptChanged.push(path);
          return;
        }
        await store.rm(path);
      });
    }

    // The listing supplies directories deepest first. Check emptiness and unlink in one
    // statement, after any child writes that may already have created their parent row.
    const sql = this.ctx.storage.sql;
    for (const directory of directories) {
      const path = normalizeWorkspacePath(directory);
      if (path === "/") throw new Error("Cannot remove the root directory");
      await this.withFileMutationQueue(scope, path, async () => {
        const prefix = `${scope}:${path}/`;
        const children = [...this.fileMutationQueues].filter(([key]) => key.startsWith(prefix));
        await Promise.all(children.map(([, done]) => done));
        // A later writer may have ensured its parent without inserting its child yet.
        if ([...this.fileMutationQueues.keys()].some(key => key.startsWith(prefix))) {
          keptDirectories.push(path);
          return;
        }
        sql.exec(`DELETE FROM ${WORKSPACE_STORE_TABLE} WHERE path = ? AND type = 'directory'
          AND NOT EXISTS (SELECT 1 FROM ${WORKSPACE_STORE_TABLE} WHERE parent_path = ?)`, path, path);
        const remaining = sql.exec(`SELECT type FROM ${WORKSPACE_STORE_TABLE} WHERE path = ?`, path).toArray()[0];
        if (remaining?.type === "directory") keptDirectories.push(path);
        else if (remaining) keptChanged.push(path);
      });
    }
    return { keptChanged, keptDirectories };
  }

  private async deleteFileFrom(
    scope: FileStoreScope,
    files: Workspace,
    normalized: string,
    options: { recursive?: boolean; force?: boolean } = {},
  ): Promise<WorkspaceWriteResponse> {
    try {
      const recursive = options.recursive === true && (await files.lstat(normalized))?.type === "directory";
      const remove = async () => {
        if (options.recursive && !recursive && (await files.lstat(normalized))?.type === "directory") {
          throw new Error("Delete target changed to a directory");
        }
        await files.rm(normalized, { recursive, force: options.force === true });
      };
      // Under the shared gate rm always gets recursive=false, even if the
      // target became a directory while waiting for its path.
      if (recursive) await this.mutationGates[scope].run("exclusive", remove);
      else await this.withFileMutationQueue(scope, normalized, remove);
      return { success: true };
    } catch (error) {
      return { success: false, error: errorMessage(error), code: "EDELETE" };
    }
  }

  async projectCreateSourceSnapshot(input: { message?: unknown } = {}): Promise<ProjectSourceSnapshot> {
    const SNAPSHOT_INLINE_CONCURRENCY = 16;
    const SNAPSHOT_SPILLED_CONCURRENCY = 4;
    const message = typeof input.message === "string" && input.message.trim()
      ? input.message.trim().slice(0, 240)
      : undefined;
    const listing = await this.projectListFiles("/", { recursive: true, includeHidden: true, limit: 50_000 });
    if (!listing.success) throw new Error(listing.error || "Failed to list project files");

    // Load the latest snapshot's blob keys so unchanged files skip R2 HEAD
    // roundtrips. Blobs are content-addressed and only deleted when the entire
    // snapshot index is cleared (projectDeleteSourceSnapshots).
    const existingIndex = await this.ctx.storage.kv.get<string[]>(PROJECT_SNAPSHOT_INDEX_KEY) ?? [];
    const latestSnapshot = existingIndex[0]
      ? await this.ctx.storage.kv.get<ProjectSourceSnapshot>(`${PROJECT_SNAPSHOT_PREFIX}${existingIndex[0]}`)
      : undefined;
    const knownBlobKeys = new Set<string>(
      (latestSnapshot?.entries ?? []).map((entry) => entry.blobKey),
    );

    // One bulk SQL query for all R2-spilled paths instead of N per-file queries.
    const spilledByPath = new Map<string, string>();
    const spilledRows = this.ctx.storage.sql
      .exec(`SELECT path, r2_key FROM ${WORKSPACE_STORE_TABLE} WHERE storage_backend = 'r2' AND r2_key IS NOT NULL`)
      .toArray() as Array<{ path?: string; r2_key?: string }>;
    for (const row of spilledRows) {
      if (typeof row.path === "string" && typeof row.r2_key === "string" && row.r2_key) {
        spilledByPath.set(row.path, row.r2_key);
      }
    }

    const inlinePaths: string[] = [];
    const spilledFiles: Array<{ path: string; r2Key: string }> = [];
    for (const entry of listing.files) {
      if (entry.type !== "file") continue;
      const path = normalizeProjectSnapshotPath(entry.absolutePath);
      if (!path || shouldIgnoreProjectSnapshotPath(path)) continue;
      const spilledKey = spilledByPath.get(`/${path}`);
      if (spilledKey) {
        spilledFiles.push({ path, r2Key: spilledKey });
      } else {
        inlinePaths.push(path);
      }
    }

    const durableId = this.ctx.id.toString();
    const ensureBlobPromises = new Map<string, Promise<void>>();
    const ensureBlobUploaded = (
      blobKey: string,
      upload: () => Promise<void>,
    ): Promise<void> => {
      if (knownBlobKeys.has(blobKey)) return Promise.resolve();
      const existing = ensureBlobPromises.get(blobKey);
      if (existing) return existing;
      const task = (async () => {
        const existingBlob = await this.env.R2_BUCKET.head(blobKey);
        if (!existingBlob) {
          await upload();
        }
        knownBlobKeys.add(blobKey);
      })();
      ensureBlobPromises.set(blobKey, task);
      return task;
    };

    const inlineEntries = await mapWithConcurrency(
      inlinePaths,
      SNAPSHOT_INLINE_CONCURRENCY,
      async (path): Promise<ProjectSourceSnapshotEntry | null> => {
        const bytes = await this.projectWorkspace.readFileBytes(`/${path}`);
        if (!bytes) return null;
        const sha256 = await sha256Hex(bytes);
        const blobKey = projectSnapshotBlobKey(durableId, sha256);
        await ensureBlobUploaded(blobKey, async () => {
          await this.env.R2_BUCKET.put(blobKey, bytes, {
            customMetadata: { type: "project-source-snapshot", sha256 },
          });
        });
        return { path, size: bytes.byteLength, sha256, blobKey };
      },
    );

    // R2-spilled files (including GB-scale adopted ones) must never be
    // buffered in the isolate: hash and copy them by streaming at low
    // concurrency so peak DO memory stays bounded.
    const spilledEntries = await mapWithConcurrency(
      spilledFiles,
      SNAPSHOT_SPILLED_CONCURRENCY,
      async ({ path, r2Key }): Promise<ProjectSourceSnapshotEntry | null> => {
        const source = await this.env.R2_BUCKET.get(r2Key);
        if (!source) return null;
        const size = source.size;
        const sha256 = await sha256Stream(source.body);
        const blobKey = projectSnapshotBlobKey(durableId, sha256);
        await ensureBlobUploaded(blobKey, async () => {
          const copySource = await this.env.R2_BUCKET.get(r2Key);
          if (!copySource) return;
          const fixed = new FixedLengthStream(size);
          const pump = copySource.body.pipeTo(fixed.writable);
          await this.env.R2_BUCKET.put(blobKey, fixed.readable, {
            customMetadata: { type: "project-source-snapshot", sha256 },
          });
          await pump;
        });
        return { path, size, sha256, blobKey };
      },
    );

    const entries: ProjectSourceSnapshotEntry[] = [];
    let totalBytes = 0;
    for (const entry of [...inlineEntries, ...spilledEntries]) {
      if (!entry) continue;
      entries.push(entry);
      totalBytes += entry.size;
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    const digestInput = JSON.stringify(entries.map((entry) => [entry.path, entry.size, entry.sha256]));
    const id = await sha256Hex(new TextEncoder().encode(digestInput));
    const snapshot: ProjectSourceSnapshot = {
      id,
      createdAt: new Date().toISOString(),
      ...(message ? { message } : {}),
      fileCount: entries.length,
      totalBytes,
      entries,
    };
    await this.ctx.storage.kv.put(`${PROJECT_SNAPSHOT_PREFIX}${id}`, snapshot);
    const index = await this.ctx.storage.kv.get<string[]>(PROJECT_SNAPSHOT_INDEX_KEY) ?? [];
    await this.ctx.storage.kv.put(PROJECT_SNAPSHOT_INDEX_KEY, [id, ...index.filter((existing) => existing !== id)].slice(0, 200));
    return snapshot;
  }

  async projectRestoreSourceSnapshot(snapshotId: unknown): Promise<ProjectSourceSnapshot> {
    return this.mutationGates.project.run("exclusive", () => this.#restoreSourceSnapshot(snapshotId));
  }

  async #restoreSourceSnapshot(snapshotId: unknown) {
    const id = requireSnapshotId(snapshotId);
    const snapshot = await this.ctx.storage.kv.get<ProjectSourceSnapshot>(`${PROJECT_SNAPSHOT_PREFIX}${id}`);
    if (!snapshot) throw new Error(`Project source snapshot not found: ${id}`);
    const keep = new Set(snapshot.entries.map((entry) => entry.path));
    const current = await this.projectListFiles("/", { recursive: true, includeHidden: true, limit: 50_000 });
    if (!current.success) throw new Error(current.error || "Failed to list project files");
    for (const entry of current.files) {
      if (entry.type !== "file") continue;
      const path = normalizeProjectSnapshotPath(entry.absolutePath);
      if (!path || shouldIgnoreProjectSnapshotPath(path) || keep.has(path)) continue;
      await this.projectWorkspace.rm(`/${path}`, { force: true });
    }
    for (const entry of snapshot.entries) {
      const object = await this.env.R2_BUCKET.get(entry.blobKey);
      if (!object) throw new Error(`Project source snapshot blob missing: ${entry.path}`);
      const bytes = new Uint8Array(await object.arrayBuffer());
      const actualSha = await sha256Hex(bytes);
      if (actualSha !== entry.sha256) throw new Error(`Project source snapshot blob hash mismatch: ${entry.path}`);
      await this.projectWorkspace.writeFileBytes(`/${entry.path}`, bytes);
    }
    return snapshot;
  }

  async projectListSourceSnapshots(limit = 20, offset = 0): Promise<ProjectSourceSnapshot[]> {
    // A page of up to 100, plus one to tell whether another page follows.
    const safeLimit = Math.max(1, Math.min(101, Math.floor(limit)));
    const start = Math.max(0, Math.floor(offset) || 0);
    const index = await this.ctx.storage.kv.get<string[]>(PROJECT_SNAPSHOT_INDEX_KEY) ?? [];
    const snapshots: ProjectSourceSnapshot[] = [];
    for (const id of index.slice(start, start + safeLimit)) {
      const snapshot = await this.ctx.storage.kv.get<ProjectSourceSnapshot>(`${PROJECT_SNAPSHOT_PREFIX}${id}`);
      if (snapshot) snapshots.push(snapshot);
    }
    return snapshots;
  }

  async projectDeleteSourceSnapshots(): Promise<{ snapshotsDeleted: number; blobsDeleted: number }> {
    const index = await this.ctx.storage.kv.get<string[]>(PROJECT_SNAPSHOT_INDEX_KEY) ?? [];
    const blobKeys = new Set<string>();
    let snapshotsDeleted = 0;
    for (const id of index) {
      const snapshot = await this.ctx.storage.kv.get<ProjectSourceSnapshot>(`${PROJECT_SNAPSHOT_PREFIX}${id}`);
      if (!snapshot) continue;
      snapshotsDeleted += 1;
      for (const entry of snapshot.entries) {
        if (entry.blobKey) blobKeys.add(entry.blobKey);
      }
      await this.ctx.storage.kv.delete(`${PROJECT_SNAPSHOT_PREFIX}${id}`);
    }
    await this.ctx.storage.kv.put(PROJECT_SNAPSHOT_INDEX_KEY, []);
    let blobsDeleted = 0;
    for (const key of blobKeys) {
      await this.env.R2_BUCKET.delete(key);
      blobsDeleted += 1;
    }
    return { snapshotsDeleted, blobsDeleted };
  }

  /** Flat registry reads: getProject/listProjects can otherwise provision or nest repositories. */
  async readOrgExportProjects(cursor?: string | null, limit = 50) {
    const after = readExportCursor("projects", cursor) ?? "";
    const projects = (await this.readProjects()).filter(project => project.id > after).sort((a, b) => a.id < b.id ? -1 : 1);
    const items = projects.slice(0, exportLimit(limit)).map(project => pickExport(project, "id name description backend kind clonedFromProjectId createdAt updatedAt artifactDefaultBranch artifactStatus"));
    return { items, cursor: projects.length > items.length ? exportCursor("projects", String(items.at(-1)!.id)) : null };
  }
  async readOrgExportProject(projectId: string) {
    const project = (await this.readProjects()).find(project => project.id === projectId);
    return project ? pickExport(project, "id name description backend kind clonedFromProjectId createdAt updatedAt artifactDefaultBranch artifactStatus") : null;
  }

  /** Artifacts.get + read token only. Missing repository metadata never provisions a repo. */
  async mintProjectArtifactReadToken(projectId: string) {
    const project = (await this.readProjects()).find(project => project.id === projectId);
    if (!project?.artifactRepoName || !project.artifactRemote || !this.env.ARTIFACTS) return null;
    try {
      const repo = await this.env.ARTIFACTS.get(project.artifactRepoName);
      const token = await repo.createToken("read", 300);
      return { token: token.plaintext, expiresAt: token.expiresAt, remote: project.artifactRemote, scope: "read" as const, ttlSeconds: 300 };
    } catch (error) {
      if (error && typeof error === "object" && "status" in error && error.status === 404) return null;
      throw error;
    }
  }

  /** Read the shell store directly: Workspace.ensureInit writes a root on first read. */
  readOrgExportFiles(path = "/", cursor?: string | null, limit = 50) {
    if (path !== "/" && (!path.startsWith("/") || !safeExportKey(path.slice(1)))) throw new Error("Invalid file path");
    const scope = `files:${path}`;
    const after = readExportCursor(scope, cursor) ?? "";
    const sql = this.ctx.storage.sql;
    if (!exportTableExists(sql, WORKSPACE_STORE_TABLE)) return { items: [], cursor: null };
    const prefix = path === "/" ? "/" : `${path}/`;
    const rows = sql.exec(`SELECT path, type, size, mime_type, target, created_at, modified_at FROM ${WORKSPACE_STORE_TABLE}
      WHERE path > ? AND path != '/' AND (path = ? OR substr(path, 1, ?) = ?) ORDER BY path LIMIT ?`, after, path, prefix.length, prefix, exportLimit(limit) + 1).toArray();
    const items = rows.slice(0, exportLimit(limit));
    return { items, cursor: rows.length > items.length ? exportCursor(scope, String(items.at(-1)!.path)) : null };
  }
  async readOrgExportFile(path: string, scope: "workspace" | "project") {
    if (!path.startsWith("/") || !safeExportKey(path.slice(1))) return null;
    const sql = this.ctx.storage.sql;
    if (!exportTableExists(sql, WORKSPACE_STORE_TABLE)) return null;
    const row = sql.exec<{ type: string; storage_backend: string; r2_key: string | null; content: string | null; content_encoding: string; mime_type: string }>(
      `SELECT type, storage_backend, r2_key, content, content_encoding, mime_type FROM ${WORKSPACE_STORE_TABLE} WHERE path = ?`, path).toArray()[0];
    if (!row || row.type !== "file") return null;
    if (row.storage_backend === "r2") {
      const prefix = `${fileStoreR2Prefix(scope, this.ctx.id.toString())}/${WORKSPACE_STORE_NAMESPACE}/`;
      if (!row.r2_key || !safeExportKey(row.r2_key) || !row.r2_key.startsWith(prefix)) throw new Error("File backing key outside export scope");
      const object = await this.env.R2_BUCKET.get(row.r2_key);
      if (!object) throw new Error("File backing object missing");
      return { stream: object.body, mimeType: row.mime_type };
    }
    const bytes = row.content_encoding === "base64" ? Uint8Array.from(atob(row.content ?? ""), c => c.charCodeAt(0)) : new TextEncoder().encode(row.content ?? "");
    return { stream: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }), mimeType: row.mime_type };
  }

  async #codePathStat(path: string): Promise<FileInfo | "symlink" | null> {
    const files = this.projectWorkspace;
    // lstat only inspects the named row. Check parents separately, in order.
    for (let slash = path.indexOf("/", 1); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      const parent = await files.lstat(path.slice(0, slash));
      if (parent?.type === "symlink") return "symlink";
      if (parent?.type !== "directory") return null;
    }
    return files.lstat(path);
  }

  *#walkProjectCode(forArchive: boolean, limit: number) {
    const sql = this.ctx.storage.sql;
    if (!exportTableExists(sql, WORKSPACE_STORE_TABLE)) return;
    const directories = ["/"];
    let remaining = limit;
    for (const directory of directories) {
      const children = sql.exec<{
        path: string; name: string; type: ProjectCodeTreeEntry["type"]; size: number; modified_at: number;
      }>(`SELECT path, name, type, size, modified_at FROM ${WORKSPACE_STORE_TABLE} WHERE parent_path = ? ORDER BY (type = 'directory') DESC, name LIMIT ?`,
        directory, remaining + 1).toArray();
      for (const child of children) {
        yield child;
        if (--remaining < 0) return;
        if (child.type === "directory" && (!forArchive || !isProjectCodeArchiveIgnored(child.path))) {
          directories.push(child.path);
        }
      }
    }
  }

  async projectCodeTree(options: { limit?: number } = {}): Promise<{ entries: ProjectCodeTreeEntry[]; truncated: boolean }> {
    const limit = Math.max(1, Math.min(PROJECT_CODE_TREE_MAX_LIMIT, Math.floor(options.limit ?? PROJECT_CODE_TREE_LIMIT)));
    const entries: ProjectCodeTreeEntry[] = [];
    for (const child of this.#walkProjectCode(false, limit)) {
      if (entries.length === limit) return { entries, truncated: true };
      entries.push({ path: child.path, type: child.type, size: child.size, modifiedAt: new Date(child.modified_at * 1000).toISOString() });
    }
    return { entries, truncated: false };
  }

  async projectCodeArchive(input: { rootName: string }): Promise<ProjectCodeArchiveResult> {
    const files: ArchiveFile[] = [];
    let walked = 0;
    let totalBytes = 0;
    for (const child of this.#walkProjectCode(true, PROJECT_CODE_TREE_MAX_LIMIT)) {
      if (++walked > PROJECT_CODE_TREE_MAX_LIMIT) return { ok: false, code: "too_large" };
      if (child.type !== "file") continue;
      totalBytes += child.size;
      if (files.length === PROJECT_CODE_ARCHIVE_MAX_FILES || totalBytes > PROJECT_CODE_ARCHIVE_MAX_BYTES) {
        return { ok: false, code: "too_large" };
      }
      files.push({ path: child.path, updatedAt: child.modified_at * 1000 });
    }
    const stream = createZipStream(this.#archiveEntries(input.rootName, files), {
      maxTotalBytes: PROJECT_CODE_ARCHIVE_MAX_BYTES,
      onSizeLimit: () => console.warn("Project archive exceeded its size limit"),
    });
    return { ok: true, stream, fileCount: files.length, totalBytes };
  }

  *#archiveEntries(rootName: string, files: ArchiveFile[]): Generator<ZipStreamEntry> {
    let skipped = 0;
    try {
      for (const { path, updatedAt } of files) {
        yield {
          name: rootName + path,
          modifiedAt: new Date(updatedAt),
          open: async () => {
            const stream = await this.#openArchiveFile(path);
            if (!stream) skipped++;
            return stream;
          },
        };
      }
    } finally {
      if (skipped) console.warn("Skipped project archive files", { count: skipped });
    }
  }

  async #openArchiveFile(path: string) {
    const stat = await this.#codePathStat(path);
    if (!stat || stat === "symlink" || stat.type !== "file") return null;
    try {
      const file = await this.#readStoredFileStream(path, "project");
      return file?.stream ?? null;
    } catch (error) {
      if (!(error instanceof FileBackingKeyOutsideExportScope)) throw error;
      console.error("Skipped project archive file with an out-of-scope backing key", { count: 1 });
      return null;
    }
  }

  async #readCodeFileBytes(path: string) {
    try {
      const row = this.#storedFileRow(path, "project");
      if (!row) return { code: "not_found" } as const;
      if (row.size > PROJECT_CODE_MAX_FILE_BYTES) return { code: "too_large", size: row.size } as const;
      if (row.storage_backend !== "r2") return { bytes: this.#inlineFileBytes(row) };
      const object = await this.#storedFileObject(row);
      if (object.size > PROJECT_CODE_MAX_FILE_BYTES) {
        await object.body.cancel();
        return { code: "too_large", size: object.size } as const;
      }
      const reader = object.body.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > PROJECT_CODE_MAX_FILE_BYTES) {
            await reader.cancel();
            return { code: "too_large", size } as const;
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { bytes };
    } catch (error) {
      if (error instanceof FileBackingKeyOutsideExportScope) return { code: "storage_error" } as const;
      throw error;
    }
  }

  async projectReadCodeFileStream(rawPath: string): Promise<WorkspaceReadFileStreamResponse> {
    const path = parseProjectCodePath(rawPath);
    if (!path) return { success: false, code: "EINVAL", error: "Invalid file path" };
    const entry = await this.#codePathStat(path);
    if (entry === "symlink" || entry?.type === "symlink") {
      return { success: false, code: "ELOOP", error: "Cannot open a symlink" };
    }
    if (entry?.type === "directory") {
      return { success: false, code: "EISDIR", error: "Cannot open a directory as a file" };
    }
    if (entry) {
      const file = await this.#readStoredFileStream(path, "project");
      if (file) return { success: true, ...file, size: entry.size };
    }
    return { success: false, error: "File not found", code: "ENOENT" };
  }

  async projectReadCodeFile(rawPath: string): Promise<ProjectCodeReadResult> {
    const path = parseProjectCodePath(rawPath);
    if (!path) return { ok: false, code: "invalid_path" };
    const stat = await this.#codePathStat(path);
    if (!stat || stat === "symlink") return { ok: false, code: "not_found" };
    if (stat.type === "directory") return { ok: false, code: "is_directory" };
    const modifiedAt = new Date(stat.updatedAt).toISOString();
    if (stat.type === "symlink") return { ok: true, file: { path, kind: "symlink", modifiedAt } };
    const { bytes, code, size } = await this.#readCodeFileBytes(path);
    if (code === "too_large") {
      return { ok: true, file: { path, kind: "too_large", size, modifiedAt, limit: PROJECT_CODE_MAX_FILE_BYTES } };
    }
    if (code) return { ok: false, code };
    const info = { path, modifiedAt, size: bytes.byteLength };
    const { content, isBinary } = decodeMaybeText(bytes);
    if (isBinary) return { ok: true, file: { ...info, kind: "binary" } };
    return { ok: true, file: { ...info, kind: "text", content, version: await sha256HexOfBytes(bytes) } };
  }

  async setProjectIdentity(identity: ProjectIdentity): Promise<void> {
    await this.mutationGates.project.run("exclusive", async () => this.#stampProjectIdentity(identity));
  }

  #stampProjectIdentity(identity: ProjectIdentity) {
    const current = this.ctx.storage.kv.get<ProjectIdentity>(PROJECT_IDENTITY_KEY);
    // Delayed stamps cannot revive a deleted generation or tombstone its replacement.
    if (current?.createdAt && identity.createdAt) {
      if (current.createdAt > identity.createdAt) return;
      if (current.createdAt === identity.createdAt && "deleted" in current) return;
    }
    this.ctx.storage.kv.put(PROJECT_IDENTITY_KEY, identity);
  }

  async projectWriteCodeFile(input: ProjectCodeWriteInput): Promise<ProjectCodeWriteResult> {
    const path = parseProjectCodePath(input.path);
    if (!path) return { ok: false, code: "invalid_path" };
    if (!input.actorUserId?.trim() || !input.projectId?.trim()) throw new Error("Code save requires an actor and project id");
    const pending = this.pendingProjectCodeSaves.get(path) ?? 0;
    if (pending >= 4) return { ok: false, code: "busy" };
    this.pendingProjectCodeSaves.set(path, pending + 1);
    try {
      return await this.withFileMutationQueue("project", path, () => this.#saveCodeFile(path, input));
    } finally {
      const remaining = this.pendingProjectCodeSaves.get(path)! - 1;
      if (remaining) this.pendingProjectCodeSaves.set(path, remaining);
      else this.pendingProjectCodeSaves.delete(path);
    }
  }

  // An agent edit through a symlink can race an editor save of the link's target.
  async #saveCodeFile(path: string, input: ProjectCodeWriteInput): Promise<ProjectCodeWriteResult> {
    const identity = this.ctx.storage.kv.get<ProjectIdentity>(PROJECT_IDENTITY_KEY);
    if (!input.projectCreatedAt || (identity && ("deleted" in identity || identity.createdAt !== input.projectCreatedAt))) {
      return { ok: false, code: "project_changed" };
    }
    if (!identity) this.ctx.storage.kv.put(PROJECT_IDENTITY_KEY, { createdAt: input.projectCreatedAt });
    const stat = await this.#codePathStat(path);
    if (!stat) return { ok: false, code: "not_found" };
    if (stat === "symlink" || stat.type === "symlink") return { ok: false, code: "symlink" };
    if (stat.type === "directory") return { ok: false, code: "is_directory" };
    const { bytes: current, code } = await this.#readCodeFileBytes(path);
    if (code) return { ok: false, code };
    let content = input.content;
    if (!isNotebookPath(path) && current[0] === 0xef && current[1] === 0xbb && current[2] === 0xbf && !content.startsWith("\uFEFF")) {
      content = "\uFEFF" + content;
    }
    const next = new TextEncoder().encode(content);
    if (next.byteLength > PROJECT_CODE_MAX_FILE_BYTES) return { ok: false, code: "too_large" };
    const invalid = validateProjectCodeContent(path, content);
    if (invalid) return { ok: false, code: invalid };
    if (decodeMaybeText(current).isBinary) return { ok: false, code: "binary" };
    const currentVersion = await sha256HexOfBytes(current);
    if (currentVersion !== input.baseVersion) return { ok: false, code: "conflict", currentVersion };
    const version = await sha256HexOfBytes(next);
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS project_code_saves (
      id INTEGER PRIMARY KEY, actor_user_id TEXT NOT NULL, project_id TEXT NOT NULL, project_created_at TEXT NOT NULL,
      path TEXT NOT NULL, old_sha256 TEXT NOT NULL, new_sha256 TEXT NOT NULL, new_size INTEGER NOT NULL, saved_at_ms INTEGER NOT NULL
    )`);
    await this.projectWorkspace.writeFile(path, content);
    sql.exec(`INSERT INTO project_code_saves (actor_user_id, project_id, project_created_at, path, old_sha256, new_sha256, new_size, saved_at_ms)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, input.actorUserId, input.projectId, input.projectCreatedAt, path, currentVersion, version, next.byteLength, Date.now());
    sql.exec("DELETE FROM project_code_saves WHERE id <= (SELECT MAX(id) FROM project_code_saves) - 10000");
    const saved = await this.projectWorkspace.lstat(path);
    if (!saved || saved.type !== "file") throw new Error("Saved project file is missing");
    return { ok: true, path, size: next.byteLength, version, modifiedAt: new Date(saved.updatedAt).toISOString() };
  }

  #storedFileRow(path: string, scope: FileStoreScope) {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<StoredFileRow>(
      `SELECT path, type, storage_backend, r2_key, size, content_encoding, mime_type FROM ${WORKSPACE_STORE_TABLE} WHERE path = ?`, path).toArray()[0];
    if (!row || row.type !== "file") return null;
    if (row.storage_backend === "r2") {
      const prefix = `${fileStoreR2Prefix(scope, this.ctx.id.toString())}/${WORKSPACE_STORE_NAMESPACE}/`;
      if (!row.r2_key || !safeExportKey(row.r2_key) || !row.r2_key.startsWith(prefix)) throw new FileBackingKeyOutsideExportScope("File backing key outside export scope");
    }
    return row;
  }

  async #readStoredFileStream(path: string, scope: FileStoreScope) {
    const row = this.#storedFileRow(path, scope);
    if (!row) return null;
    const body = row.storage_backend === "r2" ? (await this.#storedFileObject(row)).body : this.#inlineFileBytes(row);
    const stream = body instanceof Uint8Array
      ? new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(body); controller.close(); } })
      : body;
    return { stream, mimeType: row.mime_type };
  }

  async #storedFileObject(row: StoredFileRow) {
    const object = await this.env.R2_BUCKET.get(row.r2_key!);
    if (!object) throw new Error("File backing object missing");
    return object;
  }

  #inlineFileBytes(row: StoredFileRow) {
    const { content } = this.ctx.storage.sql.exec<{ content: string | null }>(
      `SELECT content FROM ${WORKSPACE_STORE_TABLE} WHERE path = ?`, row.path).one();
    return row.content_encoding === "base64" ? Uint8Array.from(atob(content ?? ""), c => c.charCodeAt(0)) : new TextEncoder().encode(content ?? "");
  }

  async listProjects(): Promise<WorkspaceProject[]> {
    return nestProjectClones((await this.readProjects()).map(toPublicProject));
  }

  // Flat project list (clones not nested under their source). Used by the
  // project delete paths to resolve targets by id/name.
  async listProjectsForMigrationReset(): Promise<WorkspaceProject[]> {
    return (await this.readProjects()).map(toPublicProject);
  }

  async getProject(projectId: unknown): Promise<WorkspaceProject | null> {
    const id = requireProjectId(projectId, "project");
    const project = (await this.readProjects()).find((candidate) => candidate.id === id);
    return project ? toPublicProject(await this.ensureProjectArtifactsReady(project)) : null;
  }

  resolveCodeProject(ref: string, { byId }: { byId: boolean }) {
    if (!ref.trim()) return null;
    const projects = this.registryEntries().filter(isProjectRegistration);
    const id = byId ? ref : normalizeGlobalProjectId(ref);
    let project = id ? projects.find(candidate => candidate.id === id) : undefined;
    if (!byId) {
      const key = projectNameKey(ref);
      const matches = projects.filter(candidate => projectNameKey(candidate.name) === key);
      if (matches.length > 1 || (matches.length === 1 && project && matches[0].id !== project.id)) return "ambiguous" as const;
      // With no slug characters the key is the shared fallback "project".
      if (!id && matches[0]?.name !== ref.trim()) return null;
      project = matches[0] ?? project;
    }
    if (!project) return null;
    if (!isWorkspaceProject(project)) return "unavailable" as const;
    return { id: project.id, name: project.name, createdAt: project.createdAt };
  }

  acquireCodeArchiveLease({ projectId, userId }: { projectId: string; userId: string }) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec(`CREATE TABLE IF NOT EXISTS code_archive_leases (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, user_id TEXT NOT NULL, expires_at_ms INTEGER NOT NULL
    )`);
    sql.exec("DELETE FROM code_archive_leases WHERE expires_at_ms <= ?", now);
    const counts = sql.exec<{ project: number; user: number }>(
      "SELECT COUNT(*) FILTER (WHERE project_id = ?) AS project, COUNT(*) FILTER (WHERE user_id = ?) AS user FROM code_archive_leases",
      projectId, userId,
    ).one();
    if (counts.project >= 3 || counts.user >= 2) return { ok: false } as const;
    const leaseId = crypto.randomUUID();
    sql.exec("INSERT INTO code_archive_leases VALUES (?, ?, ?, ?)", leaseId, projectId, userId, now + CODE_ARCHIVE_LEASE_MS);
    return { ok: true, leaseId } as const;
  }

  renewCodeArchiveLease(leaseId: string) {
    return this.ctx.storage.sql.exec(
      "UPDATE code_archive_leases SET expires_at_ms = ? WHERE id = ?", Date.now() + CODE_ARCHIVE_LEASE_MS, leaseId,
    ).rowsWritten > 0;
  }

  releaseCodeArchiveLease(leaseId: string) {
    this.ctx.storage.sql.exec("DELETE FROM code_archive_leases WHERE id = ?", leaseId);
  }

  async findProject(ref: unknown): Promise<Pick<WorkspaceProject, "id" | "name" | "createdAt"> | null> {
    if (typeof ref !== "string" || !ref.trim()) return null;
    const id = normalizeGlobalProjectId(ref);
    const projects = await this.readProjects();
    const name = projectNameKey(ref);
    // Names consisting entirely of e.g. CJK characters all slugify to "project".
    // Such names are valid; an unknown one must not select a different project.
    const project = projects.find(candidate => candidate.id === id)
      ?? projects.find(candidate => id ? projectNameKey(candidate.name) === name : candidate.name === ref.trim());
    return project ? { id: project.id, name: project.name, createdAt: project.createdAt } : null;
  }

  async getProjectByName(project: unknown): Promise<WorkspaceProject | null> {
    const nameKey = requireProjectNameKey(project, "project");
    const existing = (await this.readProjects()).find((candidate) => projectNameKey(candidate.name) === nameKey);
    return existing ? toPublicProject(await this.ensureProjectArtifactsReady(existing)) : null;
  }

  async deleteProjectsForWorkspace(workspaceId: unknown = this.ctx.id.toString()): Promise<{ deleted: WorkspaceProject[]; retained: WorkspaceProject[] }> {
    requireWorkspaceId(workspaceId);
    const projects = await this.readProjects();
    if (projects.length > 0) {
      await this.#persistProjectRemoval(projects, []);
    }

    return {
      deleted: projects.map(toPublicProject),
      retained: [],
    };
  }

  async removeProjects(projectIds: string[]): Promise<{ deleted: WorkspaceProject[]; retained: WorkspaceProject[] }> {
    const idSet = new Set(
      projectIds
        .map((projectId) => (typeof projectId === "string" ? projectId.trim() : ""))
        .filter(Boolean),
    );
    if (idSet.size === 0) {
      return { deleted: [], retained: (await this.readProjects()).map(toPublicProject) };
    }
    const projects = await this.readProjects();
    const deleted = projects.filter((project) => idSet.has(project.id));
    const retained = projects.filter((project) => !idSet.has(project.id));
    if (deleted.length > 0) {
      await this.#persistProjectRemoval(deleted, retained);
    }
    return {
      deleted: deleted.map(toPublicProject),
      retained: retained.map(toPublicProject),
    };
  }

  async #persistProjectRemoval(deleted: WorkspaceProject[], retained: WorkspaceProject[]) {
    this.ctx.storage.transactionSync(() => {
      // Legacy registrations predate the creation timestamp counter.
      const previous = this.ctx.storage.kv.get<number>(PROJECT_LAST_CREATED_AT_KEY) ?? 0;
      const latest = deleted.reduce((at, project) => Math.max(at, Date.parse(project.createdAt) || 0), previous);
      if (latest > previous) this.ctx.storage.kv.put(PROJECT_LAST_CREATED_AT_KEY, latest);
      this.writeProjects(retained);
    });
    await Promise.all(deleted.map(async project => {
      try {
        await this.#projectStub(project.id).setProjectIdentity({ deleted: true, createdAt: project.createdAt });
      } catch {
        console.error("Failed to persist project identity tombstone");
      }
    }));
  }

  #projectStub(id: string) {
    return this.env.WORKSPACE_FS.get(this.env.WORKSPACE_FS.idFromName(normalizeGlobalProjectId(id)));
  }

  async #registerProject(project: WorkspaceProject) {
    const kv = this.ctx.storage.kv;
    const checkAvailable = () => {
      this.checkReservedProject(project.id, project.name);
      const projects = this.readProjects();
      if (projects.some(existing => existing.id === project.id || projectNameKey(existing.name) === projectNameKey(project.name))) {
        throw new Error(`Project already exists: ${project.name}`);
      }
      return projects;
    };
    checkAvailable();
    // Concurrent creates for one id must stamp the same generation before either can publish it.
    const pendingKey = `project-pending-created-at:${project.id}`;
    const previous = kv.get<number>(PROJECT_LAST_CREATED_AT_KEY) ?? 0;
    const timestamp = kv.get<number>(pendingKey) ?? Math.max(Date.now(), previous + 1);
    kv.put(pendingKey, timestamp);
    kv.put(PROJECT_LAST_CREATED_AT_KEY, Math.max(previous, timestamp));
    project.createdAt = new Date(timestamp).toISOString();
    project.updatedAt = project.createdAt;
    await this.#projectStub(project.id).setProjectIdentity({ createdAt: project.createdAt });
    const projects = checkAvailable();
    if (kv.get<number>(pendingKey) !== timestamp) throw new Error(`Project registration changed: ${project.name}`);
    this.writeProjects([...projects, project]);
    kv.delete(pendingKey);
    return toPublicProject(project);
  }

  async createProject(input: {
    id?: unknown;
    name?: unknown;
    description?: unknown;
    workspaceId?: unknown;
  } = {}): Promise<WorkspaceProject> {
    const projects = await this.readProjects();
    const name = requireProjectName(input.name ?? input.id ?? `project-${projects.length + 1}`);
    const nameKey = projectNameKey(name);
    if (projects.some((project) => projectNameKey(project.name) === nameKey)) {
      throw new Error(`Project already exists: ${name}`);
    }
    const workspaceId = requireWorkspaceId(input.workspaceId);
    const id = globalProjectId(workspaceId, input.id ?? name);
    this.checkReservedProject(id, name);
    if (projects.some((project) => project.id === id)) {
      throw new Error(`Project already exists: ${name}`);
    }

    const now = new Date().toISOString();
    const description = requireProjectDescription(input.description);
    const project = await this.ensureProjectArtifactRepo({
      id,
      name,
      description,
      defaultVmId: DEFAULT_PROJECT_VM_ID,
      backend: "do-r2",
      createdAt: now,
      updatedAt: now,
    });
    return this.#registerProject(project);
  }

  async setProjectDescription(input: { project?: unknown; projectId?: unknown; description?: unknown } = {}): Promise<WorkspaceProject> {
    const projectName = input.project;
    const description = requireProjectDescription(input.description);
    const projects = await this.readProjects();
    const index = typeof projectName === "string" && projectName.trim()
      ? projects.findIndex((project) => projectNameKey(project.name) === requireProjectNameKey(projectName, "project"))
      : projects.findIndex((project) => project.id === requireProjectId(input.projectId, "project"));
    if (index === -1) {
      throw new Error(`Project not found: ${String(projectName || input.projectId || "")}`);
    }
    const updated: WorkspaceProject = {
      ...projects[index]!,
      description,
      updatedAt: new Date().toISOString(),
    };
    projects[index] = updated;
    this.writeProjects(projects);
    return toPublicProject(updated);
  }

  async cloneProject(input: {
    sourceProject?: unknown;
    sourceProjectId?: unknown;
    id?: unknown;
    name?: unknown;
    description?: unknown;
    workspaceId?: unknown;
  } = {}): Promise<WorkspaceProject> {
    const initialProjects = await this.readProjects();
    const sourceName = input.sourceProject;
    const existingSource = typeof sourceName === "string" && sourceName.trim()
      ? initialProjects.find((project) => projectNameKey(project.name) === requireProjectNameKey(sourceName, "source project"))
      : initialProjects.find((project) => project.id === requireProjectId(input.sourceProjectId, "source project"));
    if (!existingSource) {
      throw new Error(`Source project not found: ${String(sourceName || input.sourceProjectId || "")}`);
    }

    const source = existingSource.artifactRemote && existingSource.artifactStatus !== "error"
      ? existingSource
      : await this.ensureProjectArtifactRepo(existingSource);
    if (!source) {
      throw new Error(`Source project not found: ${String(sourceName || input.sourceProjectId || "")}`);
    }
    if (!source.artifactRepoName || source.artifactStatus === "error") {
      throw new Error(`Source project ${source.id} is not backed by an Artifacts repo`);
    }

    const projects = await this.readProjects();
    const cloneName = typeof input.name === "string" && input.name.trim()
      ? requireProjectName(input.name)
      : nextProjectCopyName(projects, source);
    const cloneNameKey = projectNameKey(cloneName);
    if (projects.some((project) => projectNameKey(project.name) === cloneNameKey)) {
      throw new Error(`Project already exists: ${cloneName}`);
    }
    const requestedId = input.id ?? cloneName;
    const workspaceId = requireWorkspaceId(input.workspaceId);
    const id = globalProjectId(workspaceId, requestedId);
    this.checkReservedProject(id, cloneName);
    if (projects.some((project) => project.id === id)) {
      throw new Error(`Project already exists: ${cloneName}`);
    }

    const now = new Date().toISOString();
    const description = typeof input.description === "string" && input.description.trim()
      ? input.description.trim()
      : `Clone of ${source.name}: ${projectDescription(source)}`;
    const project: WorkspaceProject = {
      id,
      name: cloneName,
      description,
      defaultVmId: DEFAULT_PROJECT_VM_ID,
      backend: "do-r2",
      clonedFromProjectId: source.id,
      artifactRemoteProjectId: source.artifactRemoteProjectId || source.id,
      artifactRepoName: source.artifactRepoName,
      artifactRepoId: source.artifactRepoId,
      artifactRemote: source.artifactRemote,
      artifactDefaultBranch: source.artifactDefaultBranch || ARTIFACTS_DEFAULT_BRANCH,
      artifactStatus: source.artifactStatus || "ready",
      createdAt: now,
      updatedAt: now,
    };
    return this.#registerProject(project);
  }

  async mintProjectArtifactToken(
    projectId: unknown,
    scope: "read" | "write" = "write",
    ttlSeconds = 600,
  ): Promise<ProjectArtifactToken> {
    const id = requireProjectId(projectId, "project");
    const existing = (await this.readProjects()).find((candidate) => candidate.id === id);
    let project = existing ?? null;
    if (!project) {
      throw new Error(`Project not found: ${String(projectId)}`);
    }
    const artifacts = this.env.ARTIFACTS;
    if (!artifacts) {
      throw new Error("ARTIFACTS binding is not configured");
    }
    if (!project.artifactRepoName || !project.artifactRemote || project.artifactStatus === "error") {
      project = await this.ensureProjectArtifactRepo(project);
    }
    if (!project.artifactRepoName || !project.artifactRemote || project.artifactStatus === "error") {
      throw new Error(`Project ${project.id} is not backed by an Artifacts repo`);
    }
    let repo: ArtifactsRepo;
    try {
      repo = await artifacts.get(project.artifactRepoName);
    } catch {
      project = await this.ensureProjectArtifactRepo(project);
      if (!project.artifactRepoName || !project.artifactRemote || project.artifactStatus === "error") {
        throw new Error(`Project ${project.id} is not backed by an Artifacts repo`);
      }
      repo = await artifacts.get(project.artifactRepoName);
    }
    const result = await repo.createToken(scope, ttlSeconds);
    return {
      project: toPublicProject(project),
      token: result.plaintext,
      expiresAt: result.expiresAt,
      artifactRemote: project.artifactRemote,
      artifactRemoteProjectId: project.artifactRemoteProjectId || project.id,
    };
  }

  private registryEntries(): unknown[] {
    const value = this.ctx.storage.kv.get<unknown>(PROJECTS_KEY);
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error("Invalid project registry");
    return value;
  }

  private readProjects(): WorkspaceProject[] {
    return this.registryEntries().filter(isWorkspaceProject);
  }

  // Older registrations can still be referenced by deployed apps. Keep them
  // intact without treating their source as available in the current store.
  private writeProjects(projects: WorkspaceProject[]) {
    const inactive = this.registryEntries().filter(entry => !isWorkspaceProject(entry));
    this.ctx.storage.kv.put(PROJECTS_KEY, [...projects, ...inactive]);
  }

  private checkReservedProject(id: string, name: string) {
    const key = projectNameKey(name);
    if (this.registryEntries().some(entry => isProjectRegistration(entry) && !isWorkspaceProject(entry)
      && (entry.id === id || projectNameKey(entry.name) === key))) {
      throw new Error("An unavailable project reserves this name or ID. Contact support before reusing it.");
    }
  }

  private async ensureProjectArtifactRepo(project: WorkspaceProject): Promise<WorkspaceProject> {
    const artifacts = this.env.ARTIFACTS;
    if (!artifacts) return project;

    const repoName = project.artifactRepoName || artifactRepoName(this.ctx.id.toString(), project.id);
    const artifactRemote = this.artifactRemoteForRepo(repoName);
    try {
      const repo = await createOrGetArtifactRepo(artifacts, repoName, project, artifactRemote);
      const updated: WorkspaceProject = {
        ...project,
        artifactRepoName: repo.name,
        artifactRepoId: repo.id,
        artifactRemote: repo.remote,
        artifactDefaultBranch: repo.defaultBranch || ARTIFACTS_DEFAULT_BRANCH,
        artifactStatus: repo.status || "ready",
        updatedAt: new Date().toISOString(),
      };
      await this.replaceProject(updated);
      return updated;
    } catch (error) {
      const message = errorMessage(error);
      if (isArtifactsBindingUnavailableError(message)) {
        const updated: WorkspaceProject = {
          ...project,
          artifactRepoName: repoName,
          artifactRemote,
          artifactRemoteProjectId: project.artifactRemoteProjectId || project.id,
          artifactDefaultBranch: project.artifactDefaultBranch || ARTIFACTS_DEFAULT_BRANCH,
          artifactStatus: "error",
          updatedAt: new Date().toISOString(),
        };
        await this.replaceProject(updated);
        console.warn("[WorkspaceFilesystemDO] Artifacts repo unavailable; continuing without repo", {
          projectId: project.id,
          repoName,
          error: message,
        });
        return updated;
      }
      console.error("[WorkspaceFilesystemDO] failed to ensure Artifacts repo", {
        projectId: project.id,
        repoName,
        error: message,
      });
      throw error;
    }
  }

  private artifactRemoteForRepo(repoName: string): string {
    const accountId = this.env.CF_ACCOUNT_ID?.trim();
    const namespace = this.env.ARTIFACTS_NAMESPACE?.trim();
    if (!accountId || !namespace) {
      return `https://artifacts.cloudflare.test/git/${encodeURIComponent(repoName)}.git`;
    }
    return `https://${accountId}.artifacts.cloudflare.net/git/${encodeURIComponent(namespace)}/${encodeURIComponent(repoName)}.git`;
  }

  private async ensureProjectArtifactsReady(project: WorkspaceProject): Promise<WorkspaceProject> {
    if (project.artifactRemote && project.artifactStatus !== "error") {
      return project;
    }
    return this.ensureProjectArtifactRepo(project);
  }

  private async replaceProject(project: WorkspaceProject): Promise<void> {
    const projects = this.readProjects();
    const index = projects.findIndex(candidate => candidate.id === project.id && candidate.createdAt === project.createdAt);
    if (index === -1) return;
    projects[index] = project;
    this.writeProjects(projects);
  }

  private async collectEntries(
    filesStore: Workspace,
    root: string,
    dir: string,
    files: WorkspaceListEntry[],
    options: { recursive: boolean; includeHidden: boolean; limit: number },
  ): Promise<void> {
    if (files.length >= options.limit) return;
    const entries = await filesStore.readDir(dir, { limit: options.limit });
    for (const entry of entries) {
      if (files.length >= options.limit) return;
      const relativePath = relativeUnderRoot(root, entry.path);
      if (!options.includeHidden && isHiddenPath(relativePath)) continue;
      files.push(toListEntry(entry, root, entry.path));
      if (options.recursive && entry.type === "directory") {
        await this.collectEntries(filesStore, root, entry.path, files, options);
      }
    }
  }
}

export class WorkspaceFilesystemClient implements WorkspaceFilesystemLike {
  constructor(
    private readonly env: Pick<WorkspaceFilesystemEnv, "WORKSPACE_FS">,
    private readonly workspaceId: string,
  ) {}

  private get stub(): DurableObjectStub<WorkspaceFilesystemDO> {
    return this.env.WORKSPACE_FS.get(this.env.WORKSPACE_FS.idFromName(this.workspaceId));
  }

  exists(path: string): Promise<WorkspaceExistsResponse> {
    return this.stub.exists(path);
  }

  readFile(path: string): Promise<WorkspaceReadFileResponse> {
    return this.stub.readFile(path);
  }

  readFileStream(path: string): Promise<WorkspaceReadFileStreamResponse> {
    return this.stub.readFileStream(path);
  }

  writeFile(path: string, content: string): Promise<WorkspaceWriteResponse> {
    return this.stub.writeFile(path, content);
  }

  editTextFile(path: string, edits: TextEdit[]): Promise<WorkspaceEditFileResponse> {
    return this.stub.editTextFile(path, edits);
  }

  writeBinaryFile(path: string, base64Content: string): Promise<WorkspaceWriteResponse> {
    return this.stub.writeBinaryFile(path, base64Content);
  }

  listFiles(
    path: string,
    options?: { recursive?: boolean; includeHidden?: boolean; limit?: number },
  ): Promise<WorkspaceListResponse> {
    return this.stub.listFiles(path, options);
  }

  mkdir(path: string, options?: { recursive?: boolean }): Promise<WorkspaceWriteResponse> {
    return this.stub.mkdir(path, options);
  }

  deleteFilesIfUnchanged(files: CopiedSourceFile[], directories: string[] = []) {
    return this.stub.deleteFilesIfUnchanged(files, directories);
  }

  deleteFile(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<WorkspaceWriteResponse> {
    return this.stub.deleteFile(path, options);
  }

  listProjects(): Promise<WorkspaceProject[]> {
    return this.stub.listProjects();
  }

  listProjectsForMigrationReset(): Promise<WorkspaceProject[]> {
    return this.stub.listProjectsForMigrationReset();
  }

  getProject(projectId: unknown): Promise<WorkspaceProject | null> {
    return this.stub.getProject(projectId);
  }

  resolveCodeProject(ref: string, options: { byId: boolean }) {
    return this.stub.resolveCodeProject(ref, options);
  }

  acquireCodeArchiveLease(input: { projectId: string; userId: string }) {
    return this.stub.acquireCodeArchiveLease(input);
  }

  renewCodeArchiveLease(leaseId: string) {
    return this.stub.renewCodeArchiveLease(leaseId);
  }

  releaseCodeArchiveLease(leaseId: string) {
    return this.stub.releaseCodeArchiveLease(leaseId);
  }

  async findProject(ref: unknown) {
    return this.stub.findProject(ref);
  }

  getProjectByName(project: unknown): Promise<WorkspaceProject | null> {
    return this.stub.getProjectByName(project);
  }

  deleteProjectsForWorkspace(workspaceId: unknown = this.workspaceId): Promise<{ deleted: WorkspaceProject[]; retained: WorkspaceProject[] }> {
    return this.stub.deleteProjectsForWorkspace(workspaceId);
  }

  removeProjects(projectIds: string[]): Promise<{ deleted: WorkspaceProject[]; retained: WorkspaceProject[] }> {
    return this.stub.removeProjects(projectIds);
  }

  createProject(input?: {
    id?: unknown;
    name?: unknown;
    description?: unknown;
  }): Promise<WorkspaceProject> {
    return this.stub.createProject({ ...input, workspaceId: this.workspaceId });
  }

  setProjectDescription(input?: { project?: unknown; projectId?: unknown; description?: unknown }): Promise<WorkspaceProject> {
    return this.stub.setProjectDescription(input);
  }

  cloneProject(input?: {
    sourceProject?: unknown;
    sourceProjectId?: unknown;
    id?: unknown;
    name?: unknown;
    description?: unknown;
  }): Promise<WorkspaceProject> {
    return this.stub.cloneProject({ ...input, workspaceId: this.workspaceId });
  }

  mintProjectArtifactToken(
    projectId: unknown,
    scope?: "read" | "write",
    ttlSeconds?: number,
  ): Promise<ProjectArtifactToken> {
    return this.stub.mintProjectArtifactToken(projectId, scope, ttlSeconds);
  }
}

export class ProjectFilesystemClient implements WorkspaceFileStoreLike {
  constructor(
    private readonly env: Pick<WorkspaceFilesystemEnv, "WORKSPACE_FS">,
    private readonly projectId: string,
  ) {}

  private get stub(): DurableObjectStub<WorkspaceFilesystemDO> {
    const normalizedProjectId = normalizeGlobalProjectId(this.projectId);
    return this.env.WORKSPACE_FS.get(this.env.WORKSPACE_FS.idFromName(normalizedProjectId));
  }

  exists(path: string): Promise<WorkspaceExistsResponse> {
    return this.stub.projectExists(path);
  }

  readFile(path: string): Promise<WorkspaceReadFileResponse> {
    return this.stub.projectReadFile(path);
  }

  codeTree(options?: { limit?: number }) {
    return this.stub.projectCodeTree(options);
  }

  codeArchive(input: { rootName: string }) {
    return this.stub.projectCodeArchive(input);
  }

  readCodeFile(path: string): Promise<ProjectCodeReadResult> {
    return this.stub.projectReadCodeFile(path);
  }

  writeCodeFile(input: ProjectCodeWriteInput): Promise<ProjectCodeWriteResult> {
    return this.stub.projectWriteCodeFile(input);
  }

  readCodeFileStream(path: string): Promise<WorkspaceReadFileStreamResponse> {
    return this.stub.projectReadCodeFileStream(path);
  }

  readFileStream(path: string): Promise<WorkspaceReadFileStreamResponse> {
    return this.stub.projectReadFileStream(path);
  }

  writeFile(path: string, content: string): Promise<WorkspaceWriteResponse> {
    return this.stub.projectWriteFile(path, content);
  }

  writeFileIfUnchanged(path: string, content: string, baseSha256: string | null) {
    return this.stub.projectWriteFileIfUnchanged(path, content, baseSha256);
  }

  editTextFile(path: string, edits: TextEdit[]): Promise<WorkspaceEditFileResponse> {
    return this.stub.projectEditTextFile(path, edits);
  }

  writeBinaryFile(path: string, base64Content: string): Promise<WorkspaceWriteResponse> {
    return this.stub.projectWriteBinaryFile(path, base64Content);
  }

  adoptR2File(
    path: string,
    stream: ReadableStream<Uint8Array>,
    expectedSize: number,
    contentType?: string,
  ): Promise<WorkspaceAdoptR2FileResponse> {
    return this.stub.projectAdoptR2File(path, stream, expectedSize, contentType);
  }

  listFiles(
    path: string,
    options?: { recursive?: boolean; includeHidden?: boolean; limit?: number },
  ): Promise<WorkspaceListResponse> {
    return this.stub.projectListFiles(path, options);
  }

  mkdir(path: string, options?: { recursive?: boolean }): Promise<WorkspaceWriteResponse> {
    return this.stub.projectMkdir(path, options);
  }

  deleteFilesIfUnchanged(files: CopiedSourceFile[], directories: string[] = []) {
    return this.stub.projectDeleteFilesIfUnchanged(files, directories);
  }

  deleteFile(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<WorkspaceWriteResponse> {
    return this.stub.projectDeleteFile(path, options);
  }

  createSourceSnapshot(input?: { message?: unknown }): Promise<ProjectSourceSnapshot> {
    return this.stub.projectCreateSourceSnapshot(input);
  }

  restoreSourceSnapshot(snapshotId: unknown): Promise<ProjectSourceSnapshot> {
    return this.stub.projectRestoreSourceSnapshot(snapshotId);
  }

  listSourceSnapshots(limit?: number, offset?: number): Promise<ProjectSourceSnapshot[]> {
    return this.stub.projectListSourceSnapshots(limit, offset);
  }

  deleteSourceSnapshots(): Promise<{ snapshotsDeleted: number; blobsDeleted: number }> {
    return this.stub.projectDeleteSourceSnapshots();
  }
}

function normalizeStoreLinkPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function normalizeRegistryId(value: unknown, fallback: string): string {
  const raw = typeof value === "string" && value.trim() ? value.trim() : fallback;
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return normalized || fallback;
}

function requireProjectId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} is required`);
  }
  const id = normalizeGlobalProjectId(value.trim());
  if (!id) throw new Error(`${label} is required`);
  return id;
}

function nextProjectCopyName(projects: WorkspaceProject[], source: WorkspaceProject): string {
  const base = `${source.name || source.id} copy`;
  const used = new Set(projects.map((project) => projectNameKey(project.name)));
  if (!used.has(projectNameKey(base))) return base;

  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base} ${index}`;
    if (!used.has(projectNameKey(candidate))) return candidate;
  }

  throw new Error(`Unable to allocate a clone name for ${source.name || source.id}`);
}

async function createOrGetArtifactRepo(
  artifacts: ArtifactsBinding,
  repoName: string,
  project: WorkspaceProject,
  artifactRemote: string,
): Promise<ReadyArtifactsRepoInfo> {
  try {
    const created = await artifacts.create(repoName, {
      description: `camelAI project ${project.id}`,
      readOnly: false,
      setDefaultBranch: ARTIFACTS_DEFAULT_BRANCH,
    });
    return normalizeArtifactCreateInfo(created, repoName, artifactRemote);
  } catch (error) {
    if (isArtifactRepoAlreadyExistsError(error)) {
      try {
        const repo = await artifacts.get(repoName);
        return await artifactRepoInfoFromHandle(repo, repoName, artifactRemote);
      } catch {
        return readyArtifactRepoInfo(repoName, artifactRemote);
      }
    }
    try {
      return await waitForArtifactRepoHandleReady(artifacts, repoName, artifactRemote);
    } catch {
      throw error;
    }
  }
}

async function waitForArtifactRepoHandleReady(
  artifacts: ArtifactsBinding,
  repoName: string,
  artifactRemote: string,
): Promise<ReadyArtifactsRepoInfo> {
  const deadline = Date.now() + ARTIFACTS_READY_TIMEOUT_MS;

  while (Date.now() < deadline) {
    try {
      const repo = await artifacts.get(repoName);
      return await artifactRepoInfoFromHandle(repo, repoName, artifactRemote);
    } catch {
      await delay(ARTIFACTS_READY_POLL_MS);
    }
  }

  throw new Error(`Artifacts repo ${repoName} was not ready within ${ARTIFACTS_READY_TIMEOUT_MS}ms.`);
}

async function artifactRepoInfoFromHandle(
  repo: ArtifactsRepo,
  repoName: string,
  artifactRemote: string,
): Promise<ReadyArtifactsRepoInfo> {
  return {
    id: await optionalStringValue(repo.id),
    name: repoName,
    remote: await optionalStringValue(repo.remote) || artifactRemote,
    defaultBranch: await optionalStringValue(repo.defaultBranch) || ARTIFACTS_DEFAULT_BRANCH,
    status: normalizeArtifactStatus(await optionalStringValue(repo.status)) || "ready",
  };
}

async function normalizeArtifactCreateInfo(
  repo: ArtifactsCreateRepoResult,
  repoName: string,
  artifactRemote: string,
): Promise<ReadyArtifactsRepoInfo> {
  return {
    id: await optionalStringValue(repo.id),
    name: repoName,
    remote: await optionalStringValue(repo.remote) || artifactRemote,
    defaultBranch: await optionalStringValue(repo.defaultBranch),
    status: normalizeArtifactStatus(await optionalStringValue(repo.status)) || "ready",
  };
}

function isArtifactRepoAlreadyExistsError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return message.includes("already exists") || message.includes("already_exist");
}

function readyArtifactRepoInfo(repoName: string, artifactRemote: string): ReadyArtifactsRepoInfo {
  return {
    name: repoName,
    remote: artifactRemote,
    defaultBranch: ARTIFACTS_DEFAULT_BRANCH,
    status: "ready",
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fileStoreR2Prefix(scope: FileStoreScope, durableId: string): string {
  return `${scope === "project" ? "project-fs" : "workspace-fs"}/${durableId}`;
}

function normalizeContentType(contentType?: string): string {
  const trimmed = typeof contentType === "string" ? contentType.trim() : "";
  return trimmed || "application/octet-stream";
}

/**
 * Stream `source` straight into an R2 object without buffering it, returning
 * R2's authoritative stored size.
 *
 * R2.put requires a *known-length* body. The source here has crossed a DO RPC
 * boundary, which strips any Content-Length the original fetch body carried
 * (production R2 rejects it with "must have a known length"), so re-frame it
 * through a FixedLengthStream sized by the VM-reported length. A byte-count
 * mismatch errors the pipe, which fails the put — so the declared size is
 * enforced, not just trusted.
 */
async function streamToR2(
  bucket: R2Bucket,
  key: string,
  source: ReadableStream<Uint8Array>,
  contentType: string,
  expectedSize: number,
): Promise<{ size: number }> {
  const fixed = new FixedLengthStream(expectedSize);
  const pump = source.pipeTo(fixed.writable);
  const put = await bucket.put(key, fixed.readable, { httpMetadata: { contentType } });
  await pump;
  return { size: typeof put?.size === "number" ? put.size : 0 };
}

async function optionalStringValue(value: unknown): Promise<string | undefined> {
  const resolved = await Promise.resolve(value);
  return typeof resolved === "string" && resolved.trim() ? resolved : undefined;
}

function normalizeArtifactStatus(status: string | undefined): ArtifactsRepoInfo["status"] {
  return status === "ready" || status === "creating" || status === "importing" || status === "forking"
    ? status
    : undefined;
}

export const __testing = {
  createOrGetArtifactRepo,
  fileStoreR2Prefix,
  isArtifactsBindingUnavailableError,
};

function artifactRepoName(_workspaceKey: string, projectId: string): string {
  return normalizeGlobalProjectId(projectId).slice(0, 63);
}

export function artifactVanityRemote(projectId: string): string {
  const project = normalizeGlobalProjectId(projectId);
  return `https://${ARTIFACTS_VANITY_HOST}/git/${project}.git`;
}

function toPublicProject(project: WorkspaceProject): WorkspaceProject {
  return {
    ...project,
    description: projectDescription(project),
    kind: project.clonedFromProjectId ? "clone" : "project",
    artifactRepoName: undefined,
    artifactRepoId: undefined,
    artifactRemote: project.artifactRemote
      ? artifactVanityRemote(project.artifactRemoteProjectId || project.id)
      : undefined,
  };
}

function nestProjectClones(projects: WorkspaceProject[]): WorkspaceProject[] {
  const byId = new Map(projects.map((project) => [project.id, project]));
  const clonesBySource = new Map<string, WorkspaceProjectCloneSummary[]>();

  for (const project of projects) {
    if (!project.clonedFromProjectId) continue;
    const sourceId = project.artifactRemoteProjectId || project.clonedFromProjectId;
    const source = byId.get(sourceId) ?? byId.get(project.clonedFromProjectId);
    project.cloneSource = source
      ? { id: source.id, name: source.name, description: projectDescription(source) }
      : { id: sourceId, name: sourceId, description: `Source project ${sourceId}.` };
    const clones = clonesBySource.get(sourceId) ?? [];
    clones.push(toProjectCloneSummary(project));
    clonesBySource.set(sourceId, clones);
  }

  for (const project of projects) {
    const clones = clonesBySource.get(project.id) ?? [];
    clones.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    project.clones = clones;
    project.cloneCount = clones.length;
  }

  return projects.filter((project) => project.kind !== "clone");
}

function toProjectCloneSummary(project: WorkspaceProject): WorkspaceProjectCloneSummary {
  if (!project.clonedFromProjectId) {
    throw new Error(`Project ${project.id} is not a clone`);
  }
  return {
    id: project.id,
    name: project.name,
    description: projectDescription(project),
    defaultVmId: project.defaultVmId,
    backend: "do-r2",
    clonedFromProjectId: project.clonedFromProjectId,
    artifactRemote: project.artifactRemote,
    artifactStatus: project.artifactStatus,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}

export function globalProjectId(workspaceId: string, value: unknown): string {
  const workspacePart = compactWorkspaceId(workspaceId);
  const slug = normalizeRegistryId(value, "project");
  const slugPart = slug.slice(0, 14) || "project";
  const hash = fnv1a(`${workspaceId}:${slug}`).toString(36).slice(0, 4).padStart(4, "0");
  return normalizeGlobalProjectId(`ca-${workspacePart}-${slugPart}-${hash}`);
}

function compactWorkspaceId(workspaceId: string): string {
  const compact = workspaceId.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (compact.length >= 32) return compact.slice(0, 32);
  return `${compact}${fnv1a(workspaceId).toString(36)}`.slice(0, 32).padEnd(32, "0");
}

function requireProjectName(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("project name is required");
  }
  return value.trim();
}

function requireProjectNameKey(value: unknown, label: string): string {
  const key = projectNameKey(requireProjectName(value));
  if (!key) throw new Error(`${label} is required`);
  return key;
}

function projectNameKey(value: unknown): string {
  return normalizeRegistryId(value, "project");
}

export { projectNameKey };
export { normalizeWorkspacePath };

function requireWorkspaceId(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("workspaceId is required to create a globally unique project id");
  }
  return value.trim();
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function isProjectRegistration(value: unknown): value is { id: string; name: string; backend?: unknown } {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "string"
    && "name" in value && typeof value.name === "string";
}

function isWorkspaceProject(value: unknown): value is WorkspaceProject {
  return isProjectRegistration(value) && value.backend === "do-r2";
}

function projectDescription(project: Pick<WorkspaceProject, "id" | "name"> & { description?: unknown }): string {
  return typeof project.description === "string" && project.description.trim()
    ? project.description.trim()
    : `Project ${project.name || project.id}.`;
}

function requireProjectDescription(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("project description is required");
  }
  const description = value.trim();
  if (!description) {
    throw new Error("project description is required");
  }
  return description;
}

function normalizeProjectSnapshotPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "").split("/").filter((part) => part && part !== "." && part !== "..").join("/");
}

function shouldIgnoreProjectSnapshotPath(path: string): boolean {
  return path.split("/").some((part) =>
    part === "node_modules" ||
    part === ".git" ||
    part === ".wrangler" ||
    part === ".cache" ||
    part === "dist" ||
    part === "build"
  );
}

function requireSnapshotId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value.trim())) {
    throw new Error("snapshot id is required");
  }
  return value.trim();
}

function projectSnapshotBlobKey(durableId: string, sha256: string): string {
  return `project-source-snapshots/${durableId}/${sha256}`;
}

async function sha256Stream(stream: ReadableStream<Uint8Array>) {
  // The workers-runtime provides DigestStream even when the ambient Crypto type lacks it.
  const digest = new (crypto as unknown as { DigestStream: new (algorithm: string) => WritableStream & { digest: Promise<ArrayBuffer> } }).DigestStream("SHA-256");
  await stream.pipeTo(digest);
  return Array.from(new Uint8Array(await digest.digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const content = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", content);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function relativeUnderRoot(root: string, path: string): string {
  const normalizedRoot = normalizeWorkspacePath(root).replace(/\/+$/, "") || "/";
  const normalizedPath = normalizeWorkspacePath(path);
  if (normalizedRoot === "/") return normalizedPath.replace(/^\/+/, "");
  if (normalizedPath === normalizedRoot) return "";
  if (normalizedPath.startsWith(`${normalizedRoot}/`)) {
    return normalizedPath.slice(normalizedRoot.length + 1);
  }
  return normalizedPath.replace(/^\/+/, "");
}

function toListEntry(entry: FileInfo, root: string, absolutePath: string): WorkspaceListEntry {
  return {
    name: entry.name,
    type: entry.type === "directory" ? "directory" : "file",
    size: entry.size,
    modifiedAt: new Date(entry.updatedAt).toISOString(),
    relativePath: relativeUnderRoot(root, absolutePath || entry.path),
    absolutePath: normalizeWorkspacePath(absolutePath || entry.path),
    mimeType: entry.mimeType,
  };
}

function isHiddenPath(path: string): boolean {
  return path.split("/").some((part) => part.startsWith("."));
}

function decodeMaybeText(bytes: Uint8Array): { content: string; isBinary: boolean } {
  if (bytes.includes(0)) {
    return { content: bytesToBase64(bytes), isBinary: true };
  }
  try {
    return { content: new TextDecoder("utf-8", { fatal: true }).decode(bytes), isBinary: false };
  } catch {
    return { content: bytesToBase64(bytes), isBinary: true };
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.slice(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isArtifactsBindingUnavailableError(message: string): boolean {
  const normalized = message.toLowerCase();
  return normalized.includes("binding artifacts needs to be run remotely") ||
    normalized.includes("artifacts binding is not configured");
}
