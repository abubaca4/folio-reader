import type { ParseContext } from '../core/contracts';
import type { TolerantXmlStreamParser } from '../tolerantXmlStream';
import type { PendingWrites } from './pendingWrites';

export async function feedXml(
  ctx: ParseContext,
  decoder: TextDecoder,
  xmlStream: TolerantXmlStreamParser,
  pendingWrites: PendingWrites
) {
  const { blob, fileSize } = ctx;
  // Stream Blob through ReadableStream -> TextDecoder -> TolerantXmlStreamParser
  const stream = blob.stream();
  const reader = stream.getReader();
  let bytesRead = 0;
  const progressTotalBytes = blob.size || fileSize;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        bytesRead += value.byteLength;
        const textChunk = decoder.decode(value, { stream: true });
        if (textChunk) {
          xmlStream.write(textChunk);
          await pendingWrites.drain();
        }
        if (progressTotalBytes > 0) {
          ctx.onProgress?.({
            stage: 'parsing',
            percent: Math.min(95, Math.round((bytesRead / progressTotalBytes) * 95)),
          });
        }
      }
    }
    const tail = decoder.decode();
    if (tail) {
      xmlStream.write(tail);
    }
    xmlStream.close();
  } finally {
    reader.releaseLock();
    await pendingWrites.drain();
  }
}
