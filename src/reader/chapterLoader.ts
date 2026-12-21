import { runWorkerChapter } from '@/workers/parserQueries';
import { isReadableChapter } from '@/parsers/refresh/chapters';
import { hasNewerParserOutput } from '@/parsers/refresh/decision';
import { getAsset, getChapter } from '@/storage/db';
import { isFixedPageFormat, type BookMetadata, type ChapterRecord } from '@/types/book';

export function hasEagerChapters(book: BookMetadata) {
  return book.format !== 'epub' && !isFixedPageFormat(book.format);
}

const inFlight = new Map<string, Promise<ChapterRecord | undefined>>();

function chapterKey(book: BookMetadata, index: number): string {
  return JSON.stringify([
    book.pathHash,
    book.cacheGeneration,
    book.addedAt,
    book.opfsKey,
    book.archiveInnerPath,
    book.parserVersion,
    book.contentHash,
    book.providerHash,
    book.remoteRev,
    book.remoteEtag,
    book.remoteMtime,
    book.remoteLastModified,
    book.fileSize,
    index,
  ]);
}

export function loadBookChapter(
  book: BookMetadata,
  chapterIndex: number
): Promise<ChapterRecord | undefined> {
  if (!Number.isInteger(chapterIndex) || chapterIndex < 0 || chapterIndex >= book.chapterCount) {
    return Promise.resolve(undefined);
  }
  const key = chapterKey(book, chapterIndex);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const request = getChapter(book.pathHash, chapterIndex)
    .then((cached) =>
      book.format === 'epub'
        ? (cached ??
          (hasNewerParserOutput(book) ? undefined : runWorkerChapter(book, chapterIndex)))
        : isReadableChapter(cached)
          ? cached
          : undefined
    )
    .finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
}

// One speculative extraction at a time; rapid navigation replaces the waiting target.
let prefetching = false;
let nextPrefetch: { book: BookMetadata; index: number } | undefined;

async function drainPrefetch(): Promise<void> {
  prefetching = true;
  try {
    while (nextPrefetch) {
      const { book, index } = nextPrefetch;
      nextPrefetch = undefined;
      await loadBookChapter(book, index).catch(() => undefined);
    }
  } finally {
    prefetching = false;
  }
}

export function prefetchAdjacentChapters(book: BookMetadata, chapterIndex: number): void {
  nextPrefetch = undefined;
  if (book.format !== 'epub' || book.chapterCount < 2) return;
  const index = chapterIndex + 1 < book.chapterCount ? chapterIndex + 1 : chapterIndex - 1;
  if (inFlight.has(chapterKey(book, index))) return;
  nextPrefetch = { book, index };
  if (!prefetching) void drainPrefetch();
}

/**
 * Hydrates `<img data-asset="...">` elements inside a container with Blob URLs from IndexedDB.
 * Returns a cleanup callback that revokes all created Object URLs on unmount/chapter change.
 */
export function hydrateChapterImages(
  container: HTMLElement,
  pathHash: string,
  onImageSettled?: () => void
): () => void {
  let active = true;
  const createdUrls: string[] = [];
  const listeners = new AbortController();
  const imgs = container.querySelectorAll<HTMLImageElement>('img[data-asset]');

  imgs.forEach((img) => {
    const assetId = img.getAttribute('data-asset');
    if (!assetId) return;
    void getAsset(pathHash, assetId).then((asset) => {
      if (!active || !asset) return;
      const url = URL.createObjectURL(asset.blob);
      createdUrls.push(url);
      if (onImageSettled) {
        const options = { once: true, signal: listeners.signal };
        img.addEventListener('load', onImageSettled, options);
        img.addEventListener('error', onImageSettled, options);
      }
      img.src = url;
    });
  });

  return () => {
    active = false;
    listeners.abort();
    for (const url of createdUrls) {
      URL.revokeObjectURL(url);
    }
  };
}
