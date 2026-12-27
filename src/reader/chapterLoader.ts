import { runWorkerChapter } from '@/workers/parserQueries';
import { isReadableChapter } from '@/parsers/refresh/chapters';
import { hasNewerParserOutput } from '@/parsers/refresh/decision';
import { t } from '@/i18n';
import { getAsset, getChapter } from '@/storage/db';
import { loadDeviceSettings } from '@/storage/settingsStore';
import { isFixedPageFormat, type BookMetadata, type ChapterRecord } from '@/types/book';
import type { DeviceLocalSettings } from '@/types/reader';
import '@/styles/readerImages.css';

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

function markBrokenImage(
  img: HTMLImageElement,
  preference: DeviceLocalSettings['brokenImages']
): () => void {
  const previousAriaHidden = img.getAttribute('aria-hidden');
  img.dataset.brokenImage = preference;
  img.setAttribute('aria-hidden', 'true');
  let placeholder: HTMLSpanElement | undefined;
  if (preference === 'show') {
    const description = img.alt.trim();
    placeholder = img.ownerDocument.createElement('span');
    placeholder.dataset.imagePlaceholder = '';
    placeholder.setAttribute('role', 'img');
    placeholder.setAttribute(
      'aria-label',
      description ? t('reader.brokenImageAlt', { description }) : t('reader.brokenImage')
    );
    img.after(placeholder);
  }
  // Keep the original marker and display the label through CSS to preserve text anchors.
  return () => {
    placeholder?.remove();
    delete img.dataset.brokenImage;
    if (previousAriaHidden === null) img.removeAttribute('aria-hidden');
    else img.setAttribute('aria-hidden', previousAriaHidden);
  };
}

/** Hydrate retained asset references and release their temporary DOM and URLs on cleanup. */
export function hydrateChapterImages(
  container: HTMLElement,
  pathHash: string,
  onImageSettled?: () => void
): () => void {
  const cleanups: (() => void)[] = [];
  const listeners = new AbortController();
  let brokenImages: DeviceLocalSettings['brokenImages'] | undefined;
  const imgs = container.querySelectorAll<HTMLImageElement>('img[data-asset]');

  const markBroken = (img: HTMLImageElement) => {
    brokenImages ??= loadDeviceSettings().brokenImages;
    cleanups.push(markBrokenImage(img, brokenImages));
    onImageSettled?.();
  };

  const hydrate = async (img: HTMLImageElement) => {
    const assetId = img.dataset.asset ?? '';
    const asset = assetId ? await getAsset(pathHash, assetId).catch(() => undefined) : undefined;
    if (listeners.signal.aborted) return;
    let url: string | undefined;
    try {
      if (asset) url = URL.createObjectURL(asset.blob);
    } catch {
      // An unusable cached blob is handled like a missing asset.
    }
    if (!url) {
      markBroken(img);
      return;
    }

    const originalSrc = img.getAttribute('src');
    const objectUrl = url;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (originalSrc === null) img.removeAttribute('src');
      else img.setAttribute('src', originalSrc);
      URL.revokeObjectURL(objectUrl);
    };
    cleanups.push(release);

    const options = { once: true, signal: listeners.signal };
    if (onImageSettled) img.addEventListener('load', onImageSettled, options);
    img.addEventListener(
      'error',
      () => {
        markBroken(img);
        release();
      },
      options
    );
    img.src = objectUrl;
  };
  imgs.forEach((img) => void hydrate(img));

  return () => {
    listeners.abort();
    for (const cleanup of cleanups) cleanup();
    cleanups.length = 0;
  };
}
