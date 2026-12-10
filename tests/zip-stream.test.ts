import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createZipStream, type ZipStreamEntry } from "../workers/main/src/zip-stream";
import { readTestZip } from "./read-test-zip";

const modifiedAt = new Date(1975, 1, 3);
function member(name: string, ...parts: string[]): ZipStreamEntry {
  return { name, modifiedAt, open: async () => new ReadableStream({
    pull(controller) {
      const part = parts.shift();
      if (part === undefined) controller.close();
      else controller.enqueue(new TextEncoder().encode(part));
    },
  }) };
}

async function* members() {
  yield member("app/empty");
  yield { name: "gone", modifiedAt, open: async () => null };
  yield member("app/資料.txt", "one", "two", "three");
}

it("round-trips descriptors, CRCs, empty files and UTF-8 names from an async iterable", async () => {
  const zip = await new Response(createZipStream(members())).arrayBuffer();
  expect(new DataView(zip).getUint16(12, true) >>> 9).toBe(0);
  expect(await readTestZip(zip)).toEqual({ "app/empty": "", "app/資料.txt": "onetwothree" });
});

it.each(["/root", "../file", "app/../file", "a\\b"])("rejects unsafe ZIP entry %s", async name => {
  await expect(new Response(createZipStream([member(name)])).arrayBuffer()).rejects.toThrow("Unsafe ZIP entry name");
});

it("errors at the aggregate byte cap and cancels the growing source", async () => {
  const cancel = vi.fn();
  let remainingChunks = 3;
  const growing = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (remainingChunks-- > 0) controller.enqueue(new Uint8Array(2));
      else controller.close();
    },
    cancel,
  });
  const later = vi.fn(async () => null);
  const zip = createZipStream([
    member("first", "abcde"),
    { name: "growing", modifiedAt, open: async () => growing },
    { name: "later", modifiedAt, open: later },
  ], { maxTotalBytes: 6 });
  await expect(new Response(zip).arrayBuffer()).rejects.toThrow("Archive exceeded its size limit");
  expect(cancel).toHaveBeenCalledOnce();
  expect(later).not.toHaveBeenCalled();
});

it("opens on demand and cancels the current file when its consumer stops", async () => {
  const cancel = vi.fn();
  const first = vi.fn(async () => new ReadableStream<Uint8Array>({ cancel }));
  const second = vi.fn(async () => null);
  const reader = createZipStream([{ name: "a", modifiedAt, open: first }, { name: "b", modifiedAt, open: second }]).getReader();
  expect(first).not.toHaveBeenCalled();
  await reader.read();
  await reader.cancel();
  expect(cancel).toHaveBeenCalledOnce();
  expect(second).not.toHaveBeenCalled();
});

it.skipIf(spawnSync("unzip", ["-v"]).error)("passes unzip -t", async () => {
  const directory = mkdtempSync(join(process.cwd(), "node_modules/.zip-test-"));
  try {
    const archive = join(directory, "test.zip");
    writeFileSync(archive, Buffer.from(await new Response(createZipStream(members())).arrayBuffer()));
    expect(execFileSync("unzip", ["-t", archive], { encoding: "utf8" })).toContain("No errors detected");
  } finally {
    rmSync(directory, { recursive: true });
  }
});
