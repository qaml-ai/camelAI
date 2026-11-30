/** OpenAI chat/completions compatibility surface for Bedrock Mantle via pi-ai. */
import { stream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { buildBaseOptions } from "@earendil-works/pi-ai/api/simple-options";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { AssistantMessage } from "@earendil-works/pi-ai";

import type { PiBedrockCall } from "./bedrock-pi-contracts.js";
import { buildBedrockPiModel } from "./bedrock-pi-model.js";
import {
  piEventStreamToSSE,
  piMessageToChatCompletion,
} from "./bedrock-pi-output.js";

export class BedrockPiCompletionError extends Error {
  constructor(
    message: string,
    readonly completion: AssistantMessage,
  ) {
    super(message);
    this.name = "BedrockPiCompletionError";
  }
}

export type { PiBedrockCall } from "./bedrock-pi-contracts.js";
export { chatCompletionToPiCall } from "./bedrock-pi-input.js";
export { buildBedrockPiModel } from "./bedrock-pi-model.js";
export {
  piEventStreamToSSE,
  piMessageToChatCompletion,
} from "./bedrock-pi-output.js";

export async function runBedrockViaPi(args: {
  call: PiBedrockCall;
  modelId: string;
  bearerToken: string;
  region?: string;
}): Promise<unknown> {
  const model = buildBedrockPiModel(args.modelId, args.region);
  if (!args.bearerToken) throw new Error(`No API key for provider: ${model.provider}`);
  // Preserve the existing provider transcript, which is read from messages.
  const transcript = normalizeContext({ messages: args.call.context.messages });
  const options = buildBaseOptions(model, transcript, {
    apiKey: args.bearerToken,
    maxTokens: args.call.maxTokens,
    temperature: args.call.temperature,
  });
  const eventStream = stream(model, transcript, {
    ...options,
    toolChoice: args.call.toolChoice,
    thinkingEnabled: false,
  });
  if (args.call.stream) return piEventStreamToSSE(eventStream, args.modelId);
  const completion = await eventStream.result();
  if (completion.stopReason === "error" || completion.stopReason === "aborted") {
    throw new BedrockPiCompletionError(
      completion.errorMessage ||
        (completion.stopReason === "error"
          ? "Bedrock request failed"
          : "Bedrock request was aborted"),
      completion,
    );
  }
  return piMessageToChatCompletion(completion, args.modelId);
}
