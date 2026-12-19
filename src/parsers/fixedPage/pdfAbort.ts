export async function withPdfAbort<T>(
  signal: AbortSignal | undefined,
  start: () => Promise<T>
): Promise<T> {
  if (!signal) return start();
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
  });
  signal.addEventListener('abort', abort, { once: true });
  try {
    const work = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return start();
    });
    const result = await Promise.race([work, stopped]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
