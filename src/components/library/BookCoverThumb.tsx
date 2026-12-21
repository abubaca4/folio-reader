import { useEffect, useState } from 'preact/hooks';
import {
  ensureCoverThumbnailFromBlob,
  getAsset,
  getCoverThumbnail,
  resolveCanonicalBookThumbnailId,
} from '@/storage';
import type { BookMetadata } from '@/types/book';

export function BookCoverThumb({
  book,
  bookId,
  format,
  thumbRev = 0,
}: {
  book?: BookMetadata;
  bookId?: string;
  format: string;
  thumbRev?: number;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const resolvedBookId = bookId?.trim() || (book ? resolveCanonicalBookThumbnailId(book) : '');

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;

    const loadCover = async () => {
      if (resolvedBookId) {
        const thumb = await getCoverThumbnail(resolvedBookId).catch(() => undefined);
        if (!active) return;
        if (thumb?.blob) {
          objectUrl = URL.createObjectURL(thumb.blob);
          setUrl(objectUrl);
          return;
        }
      }
      if (book?.coverAssetId) {
        const asset = await getAsset(book.pathHash, book.coverAssetId).catch(() => undefined);
        if (!active) return;
        if (asset?.blob) {
          objectUrl = URL.createObjectURL(asset.blob);
          setUrl(objectUrl);
          // Lazily backfill persistent lossy thumbnail for books cached prior to 0.29.0.
          void ensureCoverThumbnailFromBlob(resolvedBookId, asset.blob).catch(() => null);
          return;
        }
      }
      if (active) {
        setUrl(null);
      }
    };

    void loadCover();
    return () => {
      active = false;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [book?.pathHash, book?.coverAssetId, resolvedBookId, thumbRev]);

  if (!url) {
    return (
      <div class="book-cover-placeholder" aria-hidden="true">
        {(book?.format ?? format ?? 'fb2').toUpperCase()}
      </div>
    );
  }

  return (
    <img
      key={url}
      src={url}
      alt=""
      class="book-cover-img"
      loading="lazy"
      decoding="async"
      onError={() => {
        URL.revokeObjectURL(url);
        setUrl((current) => (current === url ? null : current));
      }}
    />
  );
}
