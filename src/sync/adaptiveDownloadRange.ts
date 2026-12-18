export const MIN_RANGE_BYTES = 64 * 1024;
const MAX_RANGE_BYTES = 16 * 1024 * 1024;
const TARGET_MS = 4000;

function nextRangeSize(bytes: number, elapsedMs: number, requested: number): number {
  const target = Math.round((bytes * TARGET_MS) / Math.max(1, elapsedMs));
  return Math.max(MIN_RANGE_BYTES, Math.min(MAX_RANGE_BYTES, requested * 4, target));
}

/** Feed the file writer directly: closing the wrapper commits a slow prefix;
 * a read error instead propagates to the writer so its uncommitted write aborts. */
export async function writeAdaptiveRange(
  body: ReadableStream<Uint8Array>,
  requested: number,
  clock: () => number,
  write: (stream: ReadableStream<Uint8Array>) => Promise<number>
): Promise<{ written: number; nextSize: number }> {
  const reader = body.getReader();
  let received = 0;
  let elapsed = 0;
  let windowBytes = 0;
  let windowMs = 0;
  let slowSize: number | undefined;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        // Do not mistake HTTP header latency, OPFS setup or writes for slow reads.
        const start = clock();
        const { done, value } = await reader.read();
        const ms = Math.max(0, clock() - start);
        if (done) {
          controller.close();
          return;
        }
        received += value.byteLength;
        elapsed += ms;
        windowBytes += value.byteLength;
        windowMs += ms;
        if (received > requested) throw new TypeError('Response exceeds the requested byte range');
        controller.enqueue(value);
        if (windowMs >= TARGET_MS && windowBytes > 0) {
          const estimate = nextRangeSize(windowBytes, windowMs, requested);
          // Finish a nearly complete range instead of paying for another round trip.
          if (requested - received > estimate) {
            slowSize = estimate;
            controller.close();
            await reader.cancel();
          }
          windowBytes = 0;
          windowMs = 0;
        }
      },
    },
    { highWaterMark: 0 }
  );

  try {
    const written = await write(stream);
    if (!written) throw new TypeError('Empty partial response');
    return { written, nextSize: slowSize ?? nextRangeSize(written, elapsed, requested) };
  } finally {
    // Also stop the fetch if opening or writing the local file failed.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
