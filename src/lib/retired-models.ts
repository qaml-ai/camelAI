import type { LlmModel } from "../types";

// Only for new requests and saved choices. Historical usage must retain the
// original provider ID. Match complete IDs so e.g. gpt-5.4 and Haiku 4.5 survive.
interface Replacement {
  picker: LlmModel;
  provider: "openai" | "google" | "anthropic";
  native: string;
}

const replacements: readonly (Replacement & { ids: readonly string[] })[] = [
  {
    provider: "openai", picker: "gpt-6.1-sol", native: "gpt-6.1-sol",
    ids: [
      "gpt-5", "gpt-5-pro", "gpt-5-chat-latest", "gpt-5.1-chat-latest",
      "gpt-5.2-chat-latest", "gpt-5.3-chat-latest", "gpt-5-codex",
      "gpt-5.1-codex", "gpt-5.1-codex-max", "gpt-5.2-codex",
      "gpt-4", "gpt-4-0314", "gpt-4-0613", "gpt-4-0613-completions",
      "gpt-4-completions", "gpt-4-1106-preview", "gpt-4-turbo", "gpt-4-turbo-completions",
      "o1", "o1-pro", "o3", "o3-mini", "o3-pro", "o3-deep-research",
    ],
  },
  {
    // Terra is available on the API, but Luna is the small GPT in the picker.
    provider: "openai", picker: "gpt-6-luna", native: "gpt-6.1-terra",
    ids: [
      "gpt-5-mini", "gpt-5.1-codex-mini", "gpt-3.5-turbo", "gpt-3.5-turbo-0125",
      "gpt-3.5-turbo-1106", "gpt-3.5-turbo-instruct", "gpt-3.5-turbo-completions",
      "o4-mini", "o4-mini-deep-research", "computer-use-preview", "babbage-002", "davinci-002",
    ],
  },
  {
    provider: "openai", picker: "gpt-6-luna", native: "gpt-6-luna",
    ids: [
      "gpt-5-nano", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-4o",
      "gpt-4o-mini", "gpt-4o-search-preview", "gpt-4o-mini-search-preview",
    ],
  },
  {
    provider: "google", picker: "gemini-3.8-flash", native: "gemini-3.8-flash",
    ids: [
      "gemini-2.0-flash", "gemini-2.0-flash-001", "gemini-2.0-flash-lite",
      "gemini-2.0-flash-lite-001", "gemini-2.0-flash-lite-preview",
      "gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-preview",
      "gemini-2.5-pro-preview", "gemini-2.5-flash-lite-preview",
      "gemini-3-pro-preview", "gemini-3.1-flash-lite-preview", "gemini-4-argon",
    ],
  },
  {
    provider: "anthropic", picker: "sonnet", native: "claude-sonnet-5-5",
    ids: [
      "claude-sonnet-4", "claude-sonnet-4-5", "claude-sonnet-4.5", "claude-3-sonnet",
      "claude-3-7-sonnet", "claude-3-7-sonnet-latest", "claude-3.7-sonnet",
      "claude-3-5-sonnet", "claude-3-5-sonnet-latest", "claude-3.5-sonnet",
    ],
  },
  {
    provider: "anthropic", picker: "opus-5.5", native: "claude-opus-5-5",
    ids: ["claude-opus-4", "claude-opus-4-1", "claude-opus-4.1", "claude-opus-4-5", "claude-opus-4.5", "claude-3-opus"],
  },
  {
    provider: "anthropic", picker: "haiku-5.5", native: "claude-haiku-5-5",
    ids: [
      "claude-3-haiku", "claude-3-5-haiku", "claude-3-5-haiku-latest", "claude-3.5-haiku",
      "claude-1.0", "claude-1.1", "claude-1.2", "claude-1.3", "claude-2.0", "claude-2.1",
      "claude-instant-1.0", "claude-instant-1.1", "claude-instant-1.2",
    ],
  },
];

export function retiredChatModel(value: string): Replacement | undefined {
  const id = value.trim().toLowerCase()
    .replace(/^openrouter\//, "")
    .replace(/^gemini\//, "google/")
    .replace(/:nitro$/, "")
    .replace(/-(?:\d{4}-\d\d-\d\d|\d{8}|\d\d-\d\d-\d{4})$/, "")
    .replace(/-preview-\d\d-\d\d$/, "-preview");
  return replacements.find(({ ids, provider }) =>
    ids.includes(id.startsWith(provider + "/") ? id.slice(provider.length + 1) : id)
  );
}

export function retiredOpenRouterModel(value: string): string | undefined {
  const model = retiredChatModel(value);
  if (!model) return undefined;
  const id = model.provider === "anthropic" ? model.native.replace(/5-5$/, "5.5") : model.native;
  return `${model.provider}/${id}`;
}

// A custom endpoint can name a private deployment anything, including an old
// public model ID. Only migrate IDs when we know who serves them.
export function currentCustomModel(baseUrl: string | undefined, id: string): string {
  if (!baseUrl) return id;
  let host;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return id;
  }
  if (host === "openrouter.ai") return retiredOpenRouterModel(id) ?? id;
  if (host === "api.deepseek.com" && /^deepseek-v4-(?:pro|flash|flash-vision-exp)$/.test(id)) {
    return "deepseek-flash";
  }
  const model = retiredChatModel(id);
  if (model && (host === "api.openai.com" && model.provider === "openai" ||
    host === "api.anthropic.com" && model.provider === "anthropic" ||
    host === "generativelanguage.googleapis.com" && model.provider === "google")) {
    return model.native;
  }
  return id;
}
