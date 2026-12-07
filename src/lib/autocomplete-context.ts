import type { Integration } from "@/types";
import type { MentionableProject } from "@/lib/mentions";

/**
 * Short, PII-free writing guidance passed via HyperWrite Autocomplete's
 * `systemPrompt` (`system_prompt`, max 2,000 Unicode chars).
 * Tells the completion model what the user is writing in camelAI without
 * leaking into the draft or replacing conversation history.
 */
export const CAMELAI_AUTOCOMPLETE_SYSTEM_PROMPT =
  'Complete the user\'s message in camelAI, an AI app builder ("Let\'s create something") where users build web apps, automations, dashboards, reports, and data analyses over connections like Stripe, Slack, Postgres, GitHub, and Notion.';

export const AUTOCOMPLETE_SYSTEM_PROMPT_MAX_CHARS = 2_000;
export const AUTOCOMPLETE_ADDITIONAL_CONTEXT_MAX_CHARS = 1_000;

const MAX_ITEM_NAME_CHARS = 60;
const MAX_CONNECTIONS_IN_CONTEXT = 10;
const MAX_PROJECTS_IN_CONTEXT = 8;

/**
 * Normalize whitespace, strip unpaired UTF-16 surrogates (rejected by the SDK),
 * and cap by Unicode code points.
 */
export function sanitizeAutocompleteText(
  value: string | null | undefined,
  maxCodePoints: number,
): string {
  if (typeof value !== "string" || maxCodePoints <= 0) return "";
  const cleaned = value
    .replace(/\p{Cs}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const codePoints = Array.from(cleaned);
  return codePoints.length > maxCodePoints
    ? codePoints.slice(0, maxCodePoints).join("").trim()
    : cleaned;
}

function truncateMultilineContext(value: string, maxCodePoints: number): string {
  const withoutSurrogates = value.replace(/\p{Cs}/gu, "").trim();
  const codePoints = Array.from(withoutSurrogates);
  if (codePoints.length <= maxCodePoints) {
    return withoutSurrogates;
  }
  return codePoints.slice(0, maxCodePoints).join("").trim();
}

export interface AutocompleteContextInput {
  workspaceName?: string | null;
  groupName?: string | null;
  connections?: ReadonlyArray<Pick<Integration, "name" | "integration_type">>;
  projects?: ReadonlyArray<Pick<MentionableProject, "name">>;
}

/**
 * Build concise, labeled, PII-free reference text passed via HyperWrite
 * Autocomplete's `additionalContext` (`additional_context`, max 12,000 chars).
 * Includes only non-sensitive workspace, group, connection, and project names.
 */
export function buildAutocompleteAdditionalContext({
  workspaceName,
  groupName,
  connections = [],
  projects = [],
}: AutocompleteContextInput): string {
  const lines: string[] = [];

  const safeWorkspace = sanitizeAutocompleteText(workspaceName, MAX_ITEM_NAME_CHARS);
  if (safeWorkspace) {
    lines.push(`Workspace: ${safeWorkspace}`);
  }

  const safeGroup = sanitizeAutocompleteText(groupName, MAX_ITEM_NAME_CHARS);
  if (safeGroup) {
    lines.push(`Chat group: ${safeGroup}`);
  }

  const connectionLabels: string[] = [];
  const seenConnections = new Set<string>();
  for (const conn of connections) {
    if (connectionLabels.length >= MAX_CONNECTIONS_IN_CONTEXT) break;
    const name = sanitizeAutocompleteText(conn.name, MAX_ITEM_NAME_CHARS);
    const type = sanitizeAutocompleteText(conn.integration_type, 32);
    const label =
      name && type && name.toLowerCase() !== type.toLowerCase()
        ? `${name} (${type})`
        : name || type;
    if (!label) continue;
    const dedupeKey = label.toLowerCase();
    if (seenConnections.has(dedupeKey)) continue;
    seenConnections.add(dedupeKey);
    connectionLabels.push(label);
  }

  if (connectionLabels.length > 0) {
    lines.push(`Connected integrations: ${connectionLabels.join(", ")}`);
  } else {
    lines.push(
      "Supported integrations: Stripe, Slack, Postgres, GitHub, Notion",
    );
  }

  const projectNames: string[] = [];
  const seenProjects = new Set<string>();
  for (const project of projects) {
    if (projectNames.length >= MAX_PROJECTS_IN_CONTEXT) break;
    const name = sanitizeAutocompleteText(project.name, MAX_ITEM_NAME_CHARS);
    if (!name) continue;
    const dedupeKey = name.toLowerCase();
    if (seenProjects.has(dedupeKey)) continue;
    seenProjects.add(dedupeKey);
    projectNames.push(name);
  }

  if (projectNames.length > 0) {
    lines.push(`Existing projects: ${projectNames.join(", ")}`);
  }

  return truncateMultilineContext(
    lines.join("\n"),
    AUTOCOMPLETE_ADDITIONAL_CONTEXT_MAX_CHARS,
  );
}
