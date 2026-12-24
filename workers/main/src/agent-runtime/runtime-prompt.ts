/**
 * What chiridion appends to a runtime agent's system prompt, and the version
 * of it (a send re-sends it when the version changes), plus a run's model
 * configuration.
 */
import { RUNTIME_TOOL_PREFIX as TOOL_PREFIX } from "../../../../src/lib/agent-runtime-shared";

/**
 * Leads chiridion's system prompt when it is appended to the runtime's: the
 * prompt was written for the in-DO tool surface, whose names and js_exec
 * bindings differ here. The runtime's code tool is `codemode` (`js_exec`
 * before camelRun's code mode), so the preamble names it neutrally.
 */
const runtimePreamble = (version: "v1" | "v2") => [
  "# camelAI tools on this runtime",
  "Your code tool is `codemode` (`js_exec` on older runtimes). Where the instructions, skills, tool descriptions or messages below say js_exec, use your code tool.",
  `In codemode always include the ${TOOL_PREFIX} prefix on camelAI tools, even when a skill or tool result uses shorthand. For example, use \`await tools.${TOOL_PREFIX}run_code({ code })\` for Python and \`await tools.${TOOL_PREFIX}write({ location: "workspace", path, content })\` for a workspace text file.`,
  `camelAI's tools are named ${TOOL_PREFIX}<tool> (for example ${TOOL_PREFIX}read, ${TOOL_PREFIX}deploy_project, ${TOOL_PREFIX}set_preview). Most ${TOOL_PREFIX}* tools and web_fetch run inside \`codemode\` (\`await tools.${TOOL_PREFIX}<tool>(args)\` / \`await tools.web_fetch(args)\`); web_search, ask_human, and human-interactive tools (${TOOL_PREFIX}prompt_app_secrets, ${TOOL_PREFIX}prompt_connection_setup, ${TOOL_PREFIX}delete_app, ${TOOL_PREFIX}delete_project, ${TOOL_PREFIX}delete_connection) are direct top-level tools.`,
  `Your code tool has no env bindings, connections object or network here: query or call a connection with ${TOOL_PREFIX}connections_query / ${TOOL_PREFIX}connections_invoke, drive a browser with ${TOOL_PREFIX}browser_launch / ${TOOL_PREFIX}browser_action, generate images or transcribe audio with ${TOOL_PREFIX}generate_image / ${TOOL_PREFIX}transcribe_audio, call a deployed app with ${TOOL_PREFIX}http_request, and read the web with web_fetch / web_search.`,
  // Hosted agents don't have the runtime's "files" builtin or its codemode fs globals.
  version === "v2" ? [
    `Use the ${TOOL_PREFIX} file tools for durable camelAI files. In codemode, read uploads with \`await tools.${TOOL_PREFIX}read({ location: "r2", path })\` using the exact relative path from the message.`,
    `The thread's /workspace scratch space is separate. To save a scratch file when the user asks, use ${TOOL_PREFIX}import_file({ source: { "$file": "/workspace/<path>" }, destination: { location, path } }).`,
  ].join(" ") : [
    "There are two filesystems.",
    "/workspace is this conversation's scratch space: files attached to messages, files tools return (under /workspace/tool-outputs/), and your own intermediate files. Read and write it from your code tool (tools.read and tools.write in codemode, fs in js_exec), and give a file to the user with present_file. It is private to this conversation and deleted with it.",
    `The camelAI workspace is the user's durable storage, shared with their apps and other chats: workspace, project and uploaded files live there (location "workspace", "project" or "r2"). Use the ${TOOL_PREFIX} file tools for it, never fs or the unprefixed tools.read and tools.write. Save something from /workspace into it only when the user asks, with ${TOOL_PREFIX}import_file ({ source: { "$file": "/workspace/<path>" }, destination: { location, path } }).`,
    "A tool result that was too long is cut, and its whole text saved under /workspace/tool-results/: read that file in parts from your code tool (tools.read with offset and length in codemode, fs.readFile in js_exec), not with the camel__ file tools.",
    "Where the instructions below name a camelAI file path (such as /workspace/AGENTS.md, or a project VM's /workspace for shell commands), that is the camelAI workspace or the project, not the scratch space.",
  ].join(" "),
  `Browser testing: \`codemode\` has no default 30-second timeout (explicit \`// @options: {"timeout_ms": ...}\` is optional and capped at 900000 ms, 15 minutes). Drive ${TOOL_PREFIX}browser_launch and ${TOOL_PREFIX}browser_action from \`codemode\`; screenshots from ${TOOL_PREFIX}browser_action with method "screenshot" (or ${TOOL_PREFIX}take_screenshot with include_image_data_url) are attached to the script's result automatically. Always close the browser session when done.`,
  `In your code tool, await tools.${TOOL_PREFIX}<tool>(args) returns the tool's data itself (for example ${TOOL_PREFIX}list_apps gives { total, count, apps: [...] }; a file read gives its text, or { text, ...details }): use it directly, without JSON.parse or unwrapping.`,
].join("\n\n");

export const RUNTIME_PROMPT_PREAMBLE = runtimePreamble("v1");
export const RUNTIME_V2_PROMPT_PREAMBLE = runtimePreamble("v2");

/**
 * The version of the instructions chiridion appends for runtime agents
 * (RUNTIME_PROMPT_PREAMBLE and the prompt after it). Bump it when they change
 * in a way existing threads must get: their next send re-sends them.
 */
export const RUNTIME_PROMPT_VERSION = 11;

export function runtimePromptConfiguration(workspaceGuidance: string | null) {
  return {
    promptVersion: RUNTIME_PROMPT_VERSION,
    ...(workspaceGuidance === null ? {} : { workspaceGuidance }),
  };
}

/** A run's configuration: a Pi model id (or the Codex forwarder's), its key scope, and its spend limit. */
export interface RuntimeRunConfig {
  model: string;
  /** `hosted` or `org_<id>`; null for the Codex forwarder (a tenant endpoint). */
  keyScope: string | null;
  /** USD the run may spend; null for no limit. */
  spendLimitUsd: number | null;
  /** Non-secret headers on every model call (the hosted scope's gateway metadata); null for none. They follow the key scope. */
  modelHeaders: Record<string, string> | null;
}
