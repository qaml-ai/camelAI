import {
  PROJECT_BUILD_ACTIVE_SESSION_MAX_WINDOW_MS,
  PROJECT_BUILD_ACTIVE_SESSION_WINDOW_MS,
} from "./container-sizing.js";
import type { ProjectBuildContainer } from "./project-build-container.js";
import type { ProjectBuildSandboxLike } from "./project-worker-bundle.js";
import { followSandboxGeneration, parseSandboxGenerationName, sandboxGenerationName } from "./sandbox-placement.js";

/**
 * Durable Object storage key holding the epoch-ms deadline until which an active
 * build session keeps the container awake. Persisted (not just in-memory) so a
 * DO eviction/restart mid-session does not drop the session back to the bare 2m
 * idle window.
 */
export const PROJECT_BUILD_SESSION_ACTIVITY_KEY = "camelaiBuildSessionActiveUntilMs";

/** Workspace names must stay distinct from placement generations. */
export function projectBuildSandboxKey(workspaceId: string): string {
  if (!workspaceId.trim()) throw new Error("workspaceId is required");
  const readable = `ws-${workspaceId}`;
  if (workspaceId.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(workspaceId) &&
      parseSandboxGenerationName(readable).generation === 0) {
    return readable;
  }
  let hex = "";
  for (let i = 0; i < workspaceId.length; i++) {
    hex += workspaceId.charCodeAt(i).toString(16).padStart(4, "0");
  }
  return `ws.${hex}`;
}

/** The workspace's build container at its current placement generation. */
export function getProjectBuildSandbox(
  env: { PROJECT_BUILD_SANDBOX?: DurableObjectNamespace<ProjectBuildContainer> },
  workspaceId: string,
): ProjectBuildSandboxLike {
  const namespace = env.PROJECT_BUILD_SANDBOX;
  if (!namespace) {
    throw new Error("PROJECT_BUILD_SANDBOX container binding is not configured");
  }
  const base = projectBuildSandboxKey(workspaceId);
  return followSandboxGeneration(
    (generation) => namespace.getByName(sandboxGenerationName(base, generation)) as unknown as ProjectBuildSandboxLike,
  );
}

/**
 * New warm-session deadline, or null when the stored one already covers it.
 * Returning null keeps a repeated touch from writing storage on every build.
 */
export function nextBuildSessionDeadline(
  nowMs: number,
  storedUntilMs: number | undefined,
  windowMs: number = PROJECT_BUILD_ACTIVE_SESSION_WINDOW_MS,
): number | null {
  const bounded = Math.min(
    Math.max(0, Number.isFinite(windowMs) ? windowMs : 0),
    PROJECT_BUILD_ACTIVE_SESSION_MAX_WINDOW_MS,
  );
  if (bounded <= 0) return null;
  const deadline = nowMs + bounded;
  const stored = typeof storedUntilMs === "number" && Number.isFinite(storedUntilMs) ? storedUntilMs : 0;
  return deadline > stored ? deadline : null;
}
