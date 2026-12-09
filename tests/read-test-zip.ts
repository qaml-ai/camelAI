import { expect } from "vitest";
import { crc32 } from "node:zlib";

/** Locate members via the central directory, independently inflate, and check both copies of the sizes/CRC. */
export async function readTestZip(buffer: ArrayBuffer) {
  const data = new DataView(buffer);
  const end = buffer.byteLength - 22;
  expect(data.getUint32(end, true)).toBe(0x06054b50);
  let record = data.getUint32(end + 16, true);
  const result: Record<string, string> = {};
  for (let i = 0; i < data.getUint16(end + 10, true); i++) {
    expect(data.getUint32(record, true)).toBe(0x02014b50);
    const crc = data.getUint32(record + 16, true);
    const compressed = data.getUint32(record + 20, true);
    const size = data.getUint32(record + 24, true);
    const nameLength = data.getUint16(record + 28, true);
    const name = new TextDecoder().decode(new Uint8Array(buffer, record + 46, nameLength));
    const local = data.getUint32(record + 42, true);
    expect(data.getUint32(local, true)).toBe(0x04034b50);
    expect(data.getUint16(local + 4, true)).toBe(20);
    expect(data.getUint16(local + 6, true)).toBe(0x0808);
    expect(data.getUint16(local + 8, true)).toBe(8);
    const start = local + 30 + data.getUint16(local + 26, true) + data.getUint16(local + 28, true);
    const descriptor = start + compressed;
    expect(data.getUint32(descriptor, true)).toBe(0x08074b50);
    expect(data.getUint32(descriptor + 4, true)).toBe(crc);
    expect(data.getUint32(descriptor + 8, true)).toBe(compressed);
    expect(data.getUint32(descriptor + 12, true)).toBe(size);
    const packed = new Response(buffer.slice(start, descriptor)).body!;
    const unpacked = await new Response(packed.pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer();
    expect(unpacked.byteLength).toBe(size);
    expect(crc32(Buffer.from(unpacked))).toBe(crc);
    result[name] = new TextDecoder().decode(unpacked);
    record += 46 + nameLength + data.getUint16(record + 30, true) + data.getUint16(record + 32, true);
  }
  expect(record).toBe(end);
  return result;
}
