import type { LocalFileStore } from '@/platform/types';

import { readStreamToBytes } from '@/utils/streams/readStreamToBytes';

export async function writeStreamChunkWithFallback(
  fileStore: LocalFileStore,
  key: string,
  offset: number,
  stream: ReadableStream<Uint8Array>,
  options: { truncate?: boolean; onChunkBytes?: (delta: number) => void }
): Promise<number> {
  if (typeof fileStore.writeChunkAtOffset === 'function') {
    return fileStore.writeChunkAtOffset(key, offset, stream, options);
  }
  if (offset === 0 || options.truncate) {
    let previous = 0;
    return fileStore.writeFromStream(key, stream, (total) => {
      options.onChunkBytes?.(total - previous);
      previous = total;
    });
  }
  const incoming = await readStreamToBytes(stream, options.onChunkBytes);
  const safeOffset = options.truncate ? 0 : Math.max(0, offset);
  const existingBlob = safeOffset > 0 ? await fileStore.getFile(key) : null;
  const existingBytes = existingBlob
    ? new Uint8Array(await existingBlob.arrayBuffer())
    : new Uint8Array(0);
  const nextLen = Math.max(
    safeOffset > 0 ? existingBytes.byteLength : 0,
    safeOffset + incoming.byteLength
  );
  const nextBuf = new Uint8Array(nextLen);
  if (safeOffset > 0 && existingBytes.byteLength > 0) {
    nextBuf.set(existingBytes.subarray(0, Math.min(existingBytes.byteLength, safeOffset)), 0);
  }
  nextBuf.set(incoming, safeOffset);
  await fileStore.writeBytes(key, nextBuf);
  return incoming.byteLength;
}

export function blobToReadableStream(blob: Blob): ReadableStream<Uint8Array> {
  if (typeof blob.stream === 'function') {
    return blob.stream() as unknown as ReadableStream<Uint8Array>;
  }
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const buf = await blob.arrayBuffer();
        controller.enqueue(new Uint8Array(buf));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
}
