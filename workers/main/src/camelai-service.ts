import { WorkerEntrypoint } from "cloudflare:workers";
import type { VirtualServiceScope } from "./virtual-service-scope.js";
import {
  executeVirtualAiRun,
  type AIVirtualBindingEnv,
  type AIVirtualBindingProps,
} from "./ai-virtual-binding.js";
import {
  generateImage,
  type GenerateImageOptions,
  type GenerateImageResult,
} from "./generate-image.js";
import { buildWorkspaceScopedR2Key } from "../../../src/lib/workspace-r2-paths.js";
import {
  AUDIO_TRANSCRIPTION_MAX_BYTES,
  transcribeAudioBase64,
  transcribeAudioBytes,
  type AudioTranscriptionResult,
} from "./audio-transcription.js";

export type CamelAiServiceProps = AIVirtualBindingProps;
export type TranscribeAudioInput =
  | string
  | {
      audio?: string;
      base64?: string;
      data?: string;
      path?: string;
    };

/** The same implementation serves the broker and legacy service bindings. */
export function createCamelAiService(
  scope: VirtualServiceScope<AIVirtualBindingEnv, CamelAiServiceProps>,
) {
  async function readMountedAudioObject(path: string): Promise<ArrayBuffer> {
    const bucket = scope.env.R2_BUCKET;
    if (!bucket) {
      throw new Error("Workspace file storage is not configured");
    }
    const resolved = resolveMountedAudioPath(path);
    if (!resolved) {
      throw new Error("path must start with uploads/ or outputs/");
    }
    const object = await bucket.get(
      buildWorkspaceScopedR2Key(
        scope.props.orgId,
        scope.props.workspaceId,
        `${resolved.bucketDir}/${resolved.relativePath}`,
      ),
    );
    if (!object) {
      throw new Error(`Audio file not found: ${path}`);
    }
    // Check the size BEFORE reading: `CAMELAI` is bound into every hosted app
    // and this runs in the shared isolate, so an oversize upload must be
    // refused from its metadata, not after a multi-hundred-MB arrayBuffer().
    if (object.size > AUDIO_TRANSCRIPTION_MAX_BYTES) {
      throw new Error("Audio file too large. Maximum size is 25MB.");
    }
    return object.arrayBuffer();
  }

  return {
    async generateImage(
      input: string | GenerateImageOptions,
    ): Promise<GenerateImageResult> {
      return generateImage(
        { run: (model, runInput) => executeVirtualAiRun(scope, model, runInput) },
        input,
      );
    },

    async transcribeAudio(
      input: TranscribeAudioInput,
    ): Promise<AudioTranscriptionResult> {
      const ai = scope.env.AI;
      if (!ai) {
        throw new Error("Audio transcription is not configured");
      }

      const path = typeof input === "object" && input !== null
        ? input.path?.trim()
        : "";
      if (path) {
        const object = await readMountedAudioObject(path);
        return transcribeAudioBytes(ai, object);
      }

      const audio = typeof input === "string"
        ? input
        : input?.audio || input?.base64 || input?.data || "";
      return transcribeAudioBase64(ai, audio);
    },
  };
}

/**
 * Virtual service binding for camelAI helpers (image generation).
 *
 * User workers bind `CAMELAI` as a service; cf-api-proxy rewrites the
 * `LocalCamelAiService` entrypoint (declared by apps scaffolded from the
 * retired create-worker starter) to this class with workspace/org props.
 */
export class CamelAiService extends WorkerEntrypoint<
  AIVirtualBindingEnv,
  CamelAiServiceProps
> {
  get #service() {
    return createCamelAiService({
      env: this.env,
      props: this.ctx.props,
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });
  }

  async generateImage(
    input: string | GenerateImageOptions,
  ): Promise<GenerateImageResult> {
    return this.#service.generateImage(input);
  }

  async transcribeAudio(
    input: TranscribeAudioInput,
  ): Promise<AudioTranscriptionResult> {
    return this.#service.transcribeAudio(input);
  }
}

function resolveMountedAudioPath(path: string): {
  bucketDir: "user-uploads" | "user-outputs";
  relativePath: string;
} | null {
  const normalized = path.trim().replace(/\\/g, "/");
  const prefixes: Array<{
    prefix: string;
    bucketDir: "user-uploads" | "user-outputs";
  }> = [
    { prefix: "uploads/", bucketDir: "user-uploads" },
    { prefix: "outputs/", bucketDir: "user-outputs" },
  ];
  for (const { prefix, bucketDir } of prefixes) {
    if (!normalized.startsWith(prefix)) continue;
    const relativePath = normalized.slice(prefix.length);
    if (
      !relativePath ||
      relativePath.startsWith("/") ||
      relativePath.split("/").some((part) => part === ".." || part === "")
    ) {
      return null;
    }
    return { bucketDir, relativePath };
  }
  return null;
}
