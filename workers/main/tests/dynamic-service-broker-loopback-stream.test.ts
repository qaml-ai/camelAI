import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/**
 * Runtime check for the pattern DynamicServiceBroker.invoke uses to forward a
 * ReadableStream it received from a `ctx.exports` loopback RPC call
 * (AIVirtualBinding.run with `stream: true`): pump it through a local
 * IdentityTransformStream under ctx.waitUntil and release the stub afterwards.
 * Runs inside real workerd through a WorkerLoader so the RPC/stream lifetime
 * semantics are the runtime's, not a mock's (see `forwardRpcStream`).
 */

const COMPATIBILITY_DATE = "2026-05-18";

const WORKER_SOURCE = `
import { WorkerEntrypoint } from "cloudflare:workers";

const encoder = new TextEncoder();

function slowStream(chunks, delayMs) {
  return new ReadableStream({
    async start(controller) {
      for (const chunk of chunks) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function drain(stream) {
  const reader = stream.getReader();
  while (!(await reader.read()).done) {}
}

export class Inner extends WorkerEntrypoint {
  async run(kind) {
    if (kind === "dto") return { ok: true, props: this.ctx.props };
    // Mirrors AIVirtualBinding.run: upstream body is tee'd, one branch is
    // drained in waitUntil for usage accounting, the other is returned.
    const upstream = slowStream(["data: a\\n", "data: b\\n", "data: c\\n"], 40);
    const [client, usage] = upstream.tee();
    this.ctx.waitUntil(drain(usage));
    return client;
  }
}

export class Broker extends WorkerEntrypoint {
  async invoke(mode, kind) {
    const stub = this.ctx.exports.Inner({ props: { orgId: "org-1" } });
    const raw = await stub.run(kind);
    if (!(raw instanceof ReadableStream)) {
      stub[Symbol.dispose]?.();
      return raw;
    }
    if (mode === "identity") {
      return raw;
    }
    if (mode === "pipe") {
      const { readable, writable } = new IdentityTransformStream();
      this.ctx.waitUntil(
        raw.pipeTo(writable).catch(() => {}).finally(() => stub[Symbol.dispose]?.()),
      );
      return readable;
    }
    throw new Error("unknown mode " + mode);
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

async function readWithin(result: unknown, ms: number): Promise<string> {
  expect(result).toBeInstanceOf(ReadableStream);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Response(result as ReadableStream).text(),
      new Promise<string>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`stream not finished after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("DynamicServiceBroker loopback stream forwarding (real workerd)", () => {
  it("forwards a DTO from a ctx.exports loopback call", async () => {
    const broker = loadWorker().getEntrypoint("Broker");
    await expect(broker.invoke("identity", "dto")).resolves.toEqual({
      ok: true,
      props: { orgId: "org-1" },
    });
  });

  // NOTE: the pre-fix "identity" mode (return the loopback stream as-is) does NOT
  // reproduce the production hang under this pool's in-process workerd, where the
  // caller is the test runner rather than a separate Worker reached over a service
  // binding. The production signal is the Workers Observability trace, not this file.

  it("piping the loopback stream through a local IdentityTransformStream delivers every byte", async () => {
    const broker = loadWorker().getEntrypoint("Broker");
    const result = await broker.invoke("pipe", "stream");
    await expect(readWithin(result, 5_000)).resolves.toBe("data: a\ndata: b\ndata: c\n");
  });
});
