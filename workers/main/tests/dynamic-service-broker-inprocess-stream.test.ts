import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/**
 * Check the broker's local-service pattern inside real workerd. The platform
 * constructs the WorkerEntrypoint; its implementation is an ordinary factory
 * receiving only env, props and waitUntil. No same-worker RPC participates.
 */
const COMPATIBILITY_DATE = "2026-05-18";

const WORKER_SOURCE = `
import { WorkerEntrypoint } from "cloudflare:workers";

const encoder = new TextEncoder();

async function drain(stream) {
  const reader = stream.getReader();
  let chunks = 0;
  try {
    while (!(await reader.read()).done) chunks++;
    return chunks;
  } finally {
    reader.releaseLock();
  }
}

function createService(scope, onUsage) {
  return {
    async run(kind) {
      if (kind === "dto") return { ok: true, props: scope.props };
      if (kind === "error") throw new Error("Hosted model credits are used up.");

      // The local producer and usage drain outlive run(). This models the
      // local provider stream tee in executeVirtualAiRun, with work deliberately
      // pending until after the RPC response transfers the client stream.
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      scope.waitUntil((async () => {
        for (const chunk of ["data: a\\n", "data: b\\n", "data: c\\n"]) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          await writer.write(encoder.encode(chunk));
        }
        await writer.close();
      })());
      const [client, usage] = readable.tee();
      scope.waitUntil(drain(usage).then((chunks) => onUsage?.(chunks)));
      return client;
    },
  };
}

export class Broker extends WorkerEntrypoint {
  async invoke(mode, kind) {
    const scope = {
      env: this.env,
      props: { orgId: "org-1", workspaceId: "workspace-1" },
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    };
    // A separate receipt makes the background usage drain observable without
    // requiring any module-level mutable state or a second RPC invocation.
    const receipt = kind === "stream-with-usage" ? new TransformStream() : null;
    const service = createService(scope, receipt ? async (chunks) => {
      const writer = receipt.writable.getWriter();
      await writer.write(encoder.encode("usage chunks: " + chunks));
      await writer.close();
    } : undefined);
    let result = await service.run(kind);
    if (result instanceof ReadableStream && mode === "telemetry-pump") {
      // The real broker retains this optional local pump for stream-close
      // telemetry. There is no upstream RPC stub to keep alive or dispose.
      const { readable, writable } = new TransformStream();
      scope.waitUntil(result.pipeTo(writable).catch(() => {}));
      result = readable;
    }
    return receipt ? { stream: result, usage: receipt.readable } : result;
  }
}

export default { fetch() { return new Response("ok"); } };
`;

interface LoadedWorker {
  getEntrypoint(name: string): { invoke(mode: string, kind: string): Promise<unknown> };
}

function loadWorker(): LoadedWorker {
  const loader = env.CODE_MODE_LOADER as unknown as {
    load(code: {
      compatibilityDate: string;
      mainModule: string;
      modules: Record<string, { js: string }>;
    }): LoadedWorker;
  };
  expect(loader?.load, "CODE_MODE_LOADER binding is required").toBeTypeOf("function");
  return loader.load({
    compatibilityDate: COMPATIBILITY_DATE,
    mainModule: "index.js",
    modules: { "index.js": { js: WORKER_SOURCE } },
  });
}

async function within<T>(operation: Promise<T>, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`operation did not settle after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readWithin(result: unknown): Promise<string> {
  expect(result).toBeInstanceOf(ReadableStream);
  return within(new Response(result as ReadableStream).text());
}

describe("DynamicServiceBroker in-process services (real workerd)", () => {
  it("returns a DTO from the plain service implementation", async () => {
    const broker = loadWorker().getEntrypoint("Broker");
    await expect(within(broker.invoke("direct", "dto"))).resolves.toEqual({
      ok: true,
      props: { orgId: "org-1", workspaceId: "workspace-1" },
    });
  });

  it("returns a credit rejection promptly through the outer RPC boundary", async () => {
    const broker = loadWorker().getEntrypoint("Broker");
    await expect(within(broker.invoke("direct", "error"))).rejects.toThrow(
      "Hosted model credits are used up.",
    );
  });

  it.each(["direct", "telemetry-pump"])(
    "%s delivers a locally produced stream and completes its background usage drain",
    async (mode) => {
      const broker = loadWorker().getEntrypoint("Broker");
      const result = await within(broker.invoke(mode, "stream-with-usage")) as {
        stream: ReadableStream;
        usage: ReadableStream;
      };
      await expect(Promise.all([readWithin(result.stream), readWithin(result.usage)]))
        .resolves.toEqual(["data: a\ndata: b\ndata: c\n", "usage chunks: 3"]);
    },
  );

  it.each(["direct", "telemetry-pump"])("%s transfers a top-level local stream", async (mode) => {
    const broker = loadWorker().getEntrypoint("Broker");
    const result = await within(broker.invoke(mode, "stream"));
    await expect(readWithin(result)).resolves.toBe("data: a\ndata: b\ndata: c\n");
  });
});
