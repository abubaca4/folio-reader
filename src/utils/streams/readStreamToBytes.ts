export async function readStreamToBytes(
  stream: ReadableStream<Uint8Array>,
  onDelta?: (deltaBytes: number) => void
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        parts.push(new Uint8Array(value));
        total += value.byteLength;
        onDelta?.(value.byteLength);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    merged.set(part, pos);
    pos += part.byteLength;
  }
  return merged;
}
