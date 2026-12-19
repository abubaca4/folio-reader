export type HeaderPageReader = (start: number, length: number) => Promise<Blob>;

interface PageRequest {
  id: number;
  start: number;
  length: number;
}
type PageReply = { id: number; blob: Blob } | { id: number; error: string };
export const PAGE_BYTES = 64 * 1024;

// Each channel belongs to exactly one scan of one file. No worker-supplied path or URL.
export function serveHeaderPages(
  port: MessagePort,
  read: HeaderPageReader,
  onError: (error: unknown) => void
): void {
  port.onmessage = async ({ data: { id, start, length } }: MessageEvent<PageRequest>) => {
    let reply: PageReply;
    try {
      if (
        !Number.isSafeInteger(start) ||
        start < 0 ||
        !Number.isInteger(length) ||
        length < 1 ||
        length > PAGE_BYTES
      ) {
        throw new Error('Invalid header byte range');
      }
      reply = { id, blob: await read(start, length) };
    } catch (error) {
      // Provider exceptions can contain request details; keep even their messages local.
      onError(error);
      reply = { id, error: 'Catalog byte range unavailable' };
    }
    port.postMessage(reply);
  };
}

export function headerPagesFromPort(port: MessagePort): HeaderPageReader {
  let sequence = 0;
  port.start();
  return (start, length) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const receive = ({ data }: MessageEvent<PageReply>) => {
        if (data.id !== id) return;
        port.removeEventListener('message', receive);
        if ('error' in data) reject(new Error(data.error));
        else resolve(data.blob);
      };
      port.addEventListener('message', receive);
      port.postMessage({ id, start, length } satisfies PageRequest);
    });
}
