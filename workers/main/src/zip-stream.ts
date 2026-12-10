export interface ZipStreamEntry {
  name: string;
  modifiedAt: Date;
  open(): Promise<ReadableStream<Uint8Array> | null>;
}

// PKZIP uses the reflected CRC-32 polynomial, starting and ending with all bits inverted.
const crcTable = Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});

function checkZip32(value: number): number {
  if (value > 0xffffffff) throw new Error("ZIP64 required: ZIP size or offset exceeds 4 GiB");
  return value;
}

type EntryMetadata = {
  name: Uint8Array;
  time: number;
  date: number;
  offset: number;
  crc: number;
  size: number;
  compressed: number;
};

function header(entry: EntryMetadata, central: boolean): Uint8Array {
  const length = central ? 46 : 30;
  const bytes = new Uint8Array(length + entry.name.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, central ? 0x02014b50 : 0x04034b50, true);
  const start = central ? 6 : 4;
  if (central) {
    view.setUint16(4, 20, true); // Version made by
    view.setUint32(42, entry.offset, true);
  }
  view.setUint16(start, 20, true); // Version needed
  view.setUint16(start + 2, 0x0808, true); // UTF-8 name and trailing data descriptor
  view.setUint16(start + 4, 8, true); // DEFLATE
  view.setUint16(start + 6, entry.time, true);
  view.setUint16(start + 8, entry.date, true);
  view.setUint32(start + 10, entry.crc, true);
  view.setUint32(start + 14, entry.compressed, true);
  view.setUint32(start + 18, entry.size, true);
  view.setUint16(start + 22, entry.name.length, true);
  bytes.set(entry.name, length);
  return bytes;
}

type ZipStreamOptions = { maxTotalBytes?: number; onSizeLimit?: () => void };

async function* zipChunks(entries: AsyncIterable<ZipStreamEntry> | Iterable<ZipStreamEntry>, signal: AbortSignal, options: ZipStreamOptions) {
  let totalBytes = 0;
  const directory: Uint8Array[] = [];
  let offset = 0;
  for await (const entry of entries) {
    if (!entry.name || entry.name.startsWith("/") || entry.name.includes("\\") || entry.name.split("/").includes("..")) {
      throw new Error("Unsafe ZIP entry name");
    }
    const name = new TextEncoder().encode(entry.name);
    if (name.length > 0xffff) throw new Error("ZIP entry name exceeds 65535 bytes");
    const file = await entry.open();
    if (!file) continue;
    const input = file.getReader();
    try {
      signal.throwIfAborted();
      if (directory.length === 0xffff) throw new Error("ZIP64 required: too many ZIP entries");
      const date = entry.modifiedAt;
      const year = Math.min(2107, Math.max(1980, date.getFullYear()));
      const meta: EntryMetadata = {
        name, offset, crc: 0, size: 0, compressed: 0,
        date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
        time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >>> 1),
      };
      const local = header(meta, false);
      offset = checkZip32(offset + local.length);
      yield local;

      let crc = 0xffffffff;
      const source = new ReadableStream<BufferSource>({
        async pull(controller) {
          const { done, value } = await input.read();
          if (done) return controller.close();
          totalBytes += value.byteLength;
          if (options.maxTotalBytes !== undefined && totalBytes > options.maxTotalBytes) {
            options.onSizeLimit?.();
            throw new Error("Archive exceeded its size limit");
          }
          meta.size = checkZip32(meta.size + value.byteLength);
          for (const byte of value) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
          controller.enqueue(value as BufferSource);
        },
        cancel: reason => input.cancel(reason),
      });
      const compressed = source.pipeThrough(new CompressionStream("deflate-raw"), { signal }).getReader();
      try {
        while (true) {
          const { value, done } = await compressed.read();
          if (done) break;
          offset = checkZip32(offset + value.byteLength);
          meta.compressed = checkZip32(meta.compressed + value.byteLength);
          yield value;
        }
      } finally {
        compressed.releaseLock();
      }

      meta.crc = (crc ^ 0xffffffff) >>> 0;
      const descriptor = new Uint8Array(16);
      const fields = new DataView(descriptor.buffer);
      fields.setUint32(0, 0x08074b50, true);
      fields.setUint32(4, meta.crc, true);
      fields.setUint32(8, meta.compressed, true);
      fields.setUint32(12, meta.size, true);
      offset = checkZip32(offset + descriptor.length);
      directory.push(header(meta, true));
      yield descriptor;
    } finally {
      try { await input.cancel(); } finally { input.releaseLock(); }
    }
  }

  const directoryOffset = offset;
  for (const record of directory) {
    offset = checkZip32(offset + record.length);
    yield record;
  }
  const end = new Uint8Array(22);
  checkZip32(offset + end.length);
  const fields = new DataView(end.buffer);
  fields.setUint32(0, 0x06054b50, true);
  fields.setUint16(8, directory.length, true);
  fields.setUint16(10, directory.length, true);
  fields.setUint32(12, offset - directoryOffset, true);
  fields.setUint32(16, directoryOffset, true);
  yield end;
}

export function createZipStream(entries: AsyncIterable<ZipStreamEntry> | Iterable<ZipStreamEntry>, options: ZipStreamOptions = {}): ReadableStream<Uint8Array> {
  const abort = new AbortController();
  const chunks = zipChunks(entries, abort.signal, options);
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await chunks.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        abort.abort(error);
        controller.error(error);
      }
    },
    async cancel(reason) {
      abort.abort(reason);
      await chunks.return();
    },
  }, { highWaterMark: 0 });
}
