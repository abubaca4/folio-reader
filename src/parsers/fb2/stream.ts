import type { ParseJob } from '../core/abstractBookParser';
import type { TolerantXmlStreamParser } from '../tolerantXmlStream';

const CHUNK_BYTES = 64 * 1024;

export async function feedXml(job: ParseJob, decoder: TextDecoder, xml: TolerantXmlStreamParser) {
  const { blob, fileSize } = job.context;
  const reader = blob.stream().getReader();
  let bytesRead = 0;
  let streamDone = false;
  const total = blob.size || fileSize;
  job.defer(async () => {
    try {
      if (!streamDone) await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  });
  while (true) {
    job.throwIfAborted();
    const { done, value } = await reader.read();
    if (done) break;
    for (let start = 0; start < value.length; start += CHUNK_BYTES) {
      job.throwIfAborted();
      const chunk = value.subarray(start, start + CHUNK_BYTES);
      await xml.write(decoder.decode(chunk, { stream: true }));
      bytesRead += chunk.length;
      if (total > 0) job.report('parsing', Math.min(95, Math.round((bytesRead / total) * 95)));
    }
  }
  streamDone = true;
  job.throwIfAborted();
  await xml.write(decoder.decode());
  await xml.close();
}
