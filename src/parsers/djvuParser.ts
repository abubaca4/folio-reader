import { getPlatform } from '@/platform';
import { getBookMetadata, getFolioDB, putBookMetadata } from '@/storage/db';
import type { BookMetadata, TocItem } from '@/types/book';
import { renderDjvuTextLayer } from '@/components/reader/djvuTextLayer';
import type {
  DjvuAction,
  DjvuBitmap,
  DjvuPageInfo,
  DjvuRequest,
  DjvuResponse,
  DjvuText,
  DjvuWorkerData,
} from '@/workers/djvuProtocol';
import { PARSER_VERSION } from './core/version';
import type { BookFormatParser, ParseContext } from './core/contracts';

export interface DjvuPage {
  width: number;
  height: number;
  render(canvas: HTMLCanvasElement): Promise<void>;
  renderText(wrapper: HTMLElement): () => void;
  cleanup(): void;
}

export interface DjvuDocument {
  numPages: number;
  getPage(oneBased: number): Promise<DjvuPage>;
  destroy(): void;
}

class DjvuWorkerClient {
  private readonly worker = new Worker(new URL('../workers/djvu.worker.ts', import.meta.url), {
    type: 'module',
  });
  private readonly pending = new Map<number, (response: DjvuResponse) => void>();
  private id = 0;
  private closed = false;

  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<DjvuResponse>) =>
      this.pending.get(data.id)?.(data);
    this.worker.onerror = (event) => this.destroy(event.message || 'DjVu worker failed');
    this.worker.onmessageerror = () => this.destroy('DjVu worker response could not be read');
  }

  request<T extends DjvuWorkerData>(action: DjvuAction, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error('DjVu document is closed'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      const finish = () => {
        this.pending.delete(id);
        signal?.removeEventListener('abort', abort);
      };
      const abort = () => {
        finish();
        this.worker.postMessage({ id, type: 'cancel', requestId: id } satisfies DjvuRequest);
        reject(signal?.reason);
      };
      this.pending.set(id, (response) => {
        finish();
        if ('error' in response) reject(new Error(response.error));
        else resolve(response.result as T);
      });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.worker.postMessage({ id, ...action } satisfies DjvuRequest);
      } catch (error) {
        finish();
        reject(error);
      }
    });
  }

  destroy(error = 'DjVu document is closed') {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    for (const [id, finish] of this.pending) finish({ id, error });
  }
}

export async function openDjvu(blob: Blob): Promise<DjvuDocument> {
  const client = new DjvuWorkerClient();
  try {
    const numPages = await client.request<number>({ type: 'open', blob });
    return {
      numPages,
      async getPage(oneBased) {
        if (!Number.isInteger(oneBased) || oneBased < 1 || oneBased > numPages) {
          throw new RangeError('DjVu page is out of range');
        }
        const index = oneBased - 1;
        const info = await client.request<DjvuPageInfo>({ type: 'page', index });
        const controller = new AbortController();
        return {
          width: info.width,
          height: info.height,
          async render(canvas) {
            const bitmap = await client.request<DjvuBitmap>(
              {
                type: 'render',
                index,
                info,
                width: canvas.width,
                height: canvas.height,
              },
              controller.signal
            );
            controller.signal.throwIfAborted();
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            const context = canvas.getContext('2d');
            if (!context) throw new Error('Cannot draw DjVu page');
            const pixels = new Uint8ClampedArray(bitmap.pixels);
            context.putImageData(new ImageData(pixels, bitmap.width, bitmap.height), 0, 0);
          },
          renderText(wrapper) {
            let active = true;
            let dispose: (() => void) | undefined;
            const clear = () => {
              active = false;
              controller.signal.removeEventListener('abort', clear);
              dispose?.();
            };
            controller.signal.addEventListener('abort', clear, { once: true });
            void client
              .request<DjvuText | undefined>({ type: 'text', index }, controller.signal)
              .then((text) => {
                if (active && text && !controller.signal.aborted)
                  dispose = renderDjvuTextLayer(wrapper, info, text);
              })
              .catch(() => {
                // OCR is optional. A corrupt text chunk must leave the scan readable.
              });
            return clear;
          },
          cleanup: () => controller.abort(),
        };
      },
      destroy: () => client.destroy(),
    };
  } catch (error) {
    client.destroy();
    throw error;
  }
}

export async function refreshCachedDjvuOutline(meta: BookMetadata): Promise<BookMetadata> {
  const book = await getBookMetadata(meta.pathHash);
  if (book?.format !== 'djvu' || book.djvuOutlineChecked || !book.opfsKey) return book ?? meta;
  const blob = await getPlatform().fileStore.getFile(book.opfsKey);
  if (!blob) return book;

  const client = new DjvuWorkerClient();
  let toc: TocItem[];
  try {
    toc = await client.request<TocItem[]>({ type: 'outline', blob, numPages: book.chapterCount });
  } finally {
    client.destroy();
  }

  const db = await getFolioDB();
  const tx = db.transaction('books', 'readwrite');
  const current = await tx.store.get(book.pathHash);
  if (
    current?.format === 'djvu' &&
    current.opfsKey === book.opfsKey &&
    current.chapterCount === book.chapterCount &&
    !current.djvuOutlineChecked
  ) {
    current.toc = toc;
    current.djvuOutlineChecked = true;
    await tx.store.put(current);
  }
  await tx.done;
  return current ?? book;
}

export class DjvuParser implements BookFormatParser {
  readonly format = 'djvu' as const;
  readonly extensions = ['.djvu', '.djv'] as const;
  canParse(fileName: string) {
    return /\.djvu?$/i.test(fileName);
  }

  async ingest(ctx: ParseContext): Promise<BookMetadata> {
    const client = new DjvuWorkerClient();
    try {
      const numPages = await client.request<number>({ type: 'open', blob: ctx.blob });
      ctx.onProgress?.({ stage: 'parsing', percent: 60 });
      const toc = await client
        .request<TocItem[]>({ type: 'outline', blob: ctx.blob, numPages })
        .catch(() => undefined);
      const now = Date.now();
      const book: BookMetadata = {
        pathHash: ctx.pathHash,
        relativePath: ctx.relativePath,
        fileName: ctx.fileName,
        fileSize: ctx.fileSize,
        opfsKey: ctx.opfsKey,
        format: 'djvu',
        parserVersion: PARSER_VERSION,
        title: ctx.fileName.replace(/\.djvu?$/i, ''),
        authors: [],
        genres: [],
        chapterCount: numPages,
        totalChars: 0,
        toc: toc ?? [],
        djvuOutlineChecked: toc !== undefined,
        isPinned: false,
        addedAt: now,
        lastOpenedAt: ctx.cachedWithoutReading ? 0 : now,
        cachedWithoutReading: ctx.cachedWithoutReading,
      };
      await putBookMetadata(book);
      ctx.onProgress?.({ stage: 'saving', percent: 100 });
      return book;
    } finally {
      client.destroy();
    }
  }
}
