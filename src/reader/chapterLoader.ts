import { getAsset, getChapter } from '@/storage';
import type { BookMetadata, ChapterRecord } from '@/types/book';

export async function loadBookChapter(
  book: BookMetadata,
  chapterIndex: number
): Promise<ChapterRecord | undefined> {
  if (chapterIndex < 0 || chapterIndex >= book.chapterCount) {
    return undefined;
  }
  if (book.format === 'epub') {
    const { loadEpubChapter } = await import('@/parsers/epubParser');
    return loadEpubChapter(book, chapterIndex);
  }
  return getChapter(book.pathHash, chapterIndex);
}

export function prefetchAdjacentChapters(book: BookMetadata, chapterIndex: number): void {
  if (book.format !== 'epub') return;
  const targets = [chapterIndex + 1, chapterIndex - 1].filter(
    (idx) => idx >= 0 && idx < book.chapterCount
  );
  for (const idx of targets) {
    void getChapter(book.pathHash, idx).then(async (cached) => {
      if (!cached) {
        const { loadEpubChapter } = await import('@/parsers/epubParser');
        return loadEpubChapter(book, idx).catch(() => {
          // Prefetch failures are non-fatal; chapter will load on demand if opened.
        });
      }
      return undefined;
    });
  }
}

/**
 * Hydrates `<img data-asset="...">` elements inside a container with Blob URLs from IndexedDB.
 * Returns a cleanup callback that revokes all created Object URLs on unmount/chapter change.
 */
export function hydrateChapterImages(
  container: HTMLElement,
  pathHash: string,
  onImageLoaded?: () => void
): () => void {
  let active = true;
  const createdUrls: string[] = [];
  const imgs = container.querySelectorAll<HTMLImageElement>('img[data-asset]');

  imgs.forEach((img) => {
    const assetId = img.getAttribute('data-asset');
    if (!assetId) return;
    void getAsset(pathHash, assetId).then((asset) => {
      if (!active || !asset) return;
      const url = URL.createObjectURL(asset.blob);
      createdUrls.push(url);
      if (onImageLoaded) {
        img.addEventListener('load', () => onImageLoaded(), { once: true });
      }
      img.src = url;
    });
  });

  return () => {
    active = false;
    for (const url of createdUrls) {
      URL.revokeObjectURL(url);
    }
  };
}
