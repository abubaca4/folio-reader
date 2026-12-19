import { getPlatform } from '@/platform';
import { getBookMetadata, getFolioDB, putBookMetadata } from '@/storage/db';
import { matchesReplacementEdition } from '@/storage/replacement/commit';
import type { BookMetadata, TocItem } from '@/types/book';
import type {
  DjvuAction,
  DjvuBitmap,
  DjvuOutlineResult,
  DjvuPageInfo,
  DjvuRequest,
  DjvuResponse,
  DjvuText,
  DjvuWorkerData,
} from '@/workers/djvuProtocol';
import { parserVersion } from './core/parserVersion';
import type { BookFormatParser, ParseContext } from './core/contracts';

export interface DjvuPage {
  width: number;
  height: number;
  render(canvas: HTMLCanvasElement): Promise<void>;
  getText(): Promise<DjvuText | undefined>;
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
          getText: () =>
            client.request<DjvuText | undefined>({ type: 'text', index }, controller.signal),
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

function hasValidatedOutline(book: BookMetadata) {
  if (book.djvuOutlineChecked !== true || !Array.isArray(book.toc) || !book.toc.length)
    return false;
  const ids = new Set<string>();
  function valid(item: TocItem, depth: number): boolean {
    if (
      !item ||
      depth > 64 ||
      ids.size >= 65_535 ||
      typeof item.id !== 'string' ||
      !item.id ||
      ids.has(item.id) ||
      typeof item.title !== 'string' ||
      !item.title.trim() ||
      !Number.isSafeInteger(item.chapterIndex) ||
      item.chapterIndex < 0 ||
      item.chapterIndex >= book.chapterCount ||
      !Array.isArray(item.children)
    )
      return false;
    ids.add(item.id);
    for (const child of item.children) {
      if (!valid(child, depth + 1)) return false;
    }
    return true;
  }
  for (const item of book.toc) {
    if (!valid(item, 0)) return false;
  }
  return true;
}

async function readCachedOutline(blob: Blob, numPages: number) {
  const client = new DjvuWorkerClient();
  try {
    return await client.request<DjvuOutlineResult>({ type: 'outline', blob, numPages });
  } finally {
    client.destroy();
  }
}

export async function migrateDjvuV5Outline(meta: BookMetadata): Promise<BookMetadata> {
  const book = await getBookMetadata(meta.pathHash);
  if (!matchesReplacementEdition(meta, book))
    throw new DOMException('Cached edition changed', 'AbortError');
  if (!book.opfsKey) return book;
  const blob = await getPlatform().fileStore.getFile(book.opfsKey);
  if (!blob?.size) return book;
  const outline = hasValidatedOutline(book)
    ? undefined
    : await readCachedOutline(blob, book.chapterCount);

  const db = await getFolioDB();
  const tx = db.transaction('books', 'readwrite');
  const current = await tx.store.get(book.pathHash);
  if (matchesReplacementEdition(book, current) && (outline || hasValidatedOutline(current))) {
    if (outline) current.toc = outline.toc;
    current.parserVersion = parserVersion('djvu');
    delete current.djvuOutlineChecked;
    await tx.store.put(current);
  }
  await tx.done;
  if (!current) throw new DOMException('Cached edition removed', 'AbortError');
  return current;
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
      const outline = await client
        .request<DjvuOutlineResult>({ type: 'outline', blob: ctx.blob, numPages })
        .catch(() => undefined);
      const now = Date.now();
      const book: BookMetadata = {
        pathHash: ctx.pathHash,
        relativePath: ctx.relativePath,
        fileName: ctx.fileName,
        fileSize: ctx.fileSize,
        opfsKey: ctx.opfsKey,
        format: 'djvu',
        ...(outline && { parserVersion: parserVersion('djvu') }),
        title: ctx.fileName.replace(/\.djvu?$/i, ''),
        authors: [],
        genres: [],
        chapterCount: numPages,
        totalChars: 0,
        toc: outline?.toc ?? [],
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
