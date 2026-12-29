import type { BookMetadata } from '@/types/book';
import {
  type CoverThumbnailRecord,
  deleteCoverThumbnail,
  deleteCoverThumbnailsBySourcePathKey,
  getAsset,
  getCoverThumbnail,
  getFolioDB,
  notifyCoverThumbnailsUpdated,
  putCoverThumbnail,
  subscribeCoverThumbnailsUpdated,
} from './db';
import { cloudThumbnailSourceId, parseSourceUri, stripLocalCloudCachePrefix } from './providers';

export { subscribeCoverThumbnailsUpdated };

const MAX_COVER_THUMB_WIDTH = 160;
const MAX_COVER_THUMB_HEIGHT = 240;
const WEBP_THUMB_QUALITY = 0.78;
const JPEG_THUMB_QUALITY = 0.8;

export interface DecodedCoverSource {
  width: number;
  height: number;
  draw: (
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    w: number,
    h: number
  ) => void;
  close?: () => void;
}

export interface GeneratedCoverThumbnail {
  blob: Blob;
  mimeType: 'image/webp' | 'image/jpeg';
  width: number;
  height: number;
}

/**
 * Computes scaled dimensions that fit inside `maxWidth × maxHeight` while preserving
 * aspect ratio and never upscaling smaller images.
 */
export function computeThumbnailDimensions(
  srcWidth: number,
  srcHeight: number,
  maxWidth = MAX_COVER_THUMB_WIDTH,
  maxHeight = MAX_COVER_THUMB_HEIGHT
): { width: number; height: number } {
  if (
    !Number.isFinite(srcWidth) ||
    !Number.isFinite(srcHeight) ||
    srcWidth <= 0 ||
    srcHeight <= 0 ||
    maxWidth <= 0 ||
    maxHeight <= 0
  ) {
    return { width: 0, height: 0 };
  }
  const scale = Math.min(1, maxWidth / srcWidth, maxHeight / srcHeight);
  return {
    width: Math.max(1, Math.round(srcWidth * scale)),
    height: Math.max(1, Math.round(srcHeight * scale)),
  };
}

async function decodeCoverBlob(blob: Blob): Promise<DecodedCoverSource | null> {
  if (!blob.size) return null;
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          width: bitmap.width,
          height: bitmap.height,
          draw: (ctx, w, h) => {
            ctx.drawImage(bitmap, 0, 0, w, h);
          },
          close: () => {
            try {
              bitmap.close();
            } catch {
              // Ignore close errors.
            }
          },
        };
      }
      bitmap.close?.();
    } catch {
      // Fall back to HTMLImageElement decoding below.
    }
  }

  if (
    typeof document !== 'undefined' &&
    typeof Image !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = url;
      });
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (w > 0 && h > 0) {
        return {
          width: w,
          height: h,
          draw: (ctx, targetW, targetH) => {
            ctx.drawImage(img, 0, 0, targetW, targetH);
          },
        };
      }
    } catch {
      return null;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  return null;
}

async function canvasToLossyBlob(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  mimeType: 'image/webp' | 'image/jpeg',
  quality: number
): Promise<Blob | null> {
  try {
    if ('convertToBlob' in canvas && typeof canvas.convertToBlob === 'function') {
      const blob = await canvas.convertToBlob({ type: mimeType, quality });
      if (blob && blob.type === mimeType && blob.size > 0) {
        return blob;
      }
      return null;
    }
    if ('toBlob' in canvas && typeof canvas.toBlob === 'function') {
      const blob = await new Promise<Blob | null>((resolve) => {
        try {
          (canvas as HTMLCanvasElement).toBlob((b) => resolve(b), mimeType, quality);
        } catch {
          resolve(null);
        }
      });
      if (blob && blob.type === mimeType && blob.size > 0) {
        return blob;
      }
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

function createCanvasSurface(
  width: number,
  height: number
): {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
} | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (ctx) return { canvas, ctx };
    } catch {
      // Fall back to <canvas>.
    }
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) return { canvas, ctx };
  }
  return null;
}

function enableThumbnailSmoothing(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
): void {
  if ('imageSmoothingEnabled' in ctx) {
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) {
      ctx.imageSmoothingQuality = 'high';
    }
  }
}

/**
 * Downscales an image Blob into a lossy WebP (q=0.78) or JPEG (q=0.80) thumbnail
 * bounded to max 160×240 px. Never outputs PNG thumbnails.
 */
export async function generateCoverThumbnailBlob(
  sourceBlob: Blob,
  options?: {
    maxWidth?: number;
    maxHeight?: number;
    decode?: (blob: Blob) => Promise<DecodedCoverSource | null>;
  }
): Promise<GeneratedCoverThumbnail | null> {
  const maxWidth = options?.maxWidth ?? MAX_COVER_THUMB_WIDTH;
  const maxHeight = options?.maxHeight ?? MAX_COVER_THUMB_HEIGHT;
  const decoded = await (options?.decode
    ? options.decode(sourceBlob)
    : decodeCoverBlob(sourceBlob));
  if (!decoded) return null;

  try {
    const { width, height } = computeThumbnailDimensions(
      decoded.width,
      decoded.height,
      maxWidth,
      maxHeight
    );
    if (width <= 0 || height <= 0) return null;

    const surface = createCanvasSurface(width, height);
    if (!surface) return null;

    const { canvas, ctx } = surface;
    enableThumbnailSmoothing(ctx);
    decoded.draw(ctx, width, height);

    const webpBlob = await canvasToLossyBlob(canvas, 'image/webp', WEBP_THUMB_QUALITY);
    if (webpBlob) {
      return { blob: webpBlob, mimeType: 'image/webp', width, height };
    }

    // JPEG has no alpha channel: composite onto white before re-encoding as lossy JPEG.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    decoded.draw(ctx, width, height);

    const jpegBlob = await canvasToLossyBlob(canvas, 'image/jpeg', JPEG_THUMB_QUALITY);
    if (jpegBlob) {
      return { blob: jpegBlob, mimeType: 'image/jpeg', width, height };
    }

    return null;
  } finally {
    decoded.close?.();
  }
}

export function resolveCanonicalBookThumbnailId(
  meta: Pick<BookMetadata, 'syncBookId' | 'contentHash' | 'pathHash'>
): string {
  return meta.syncBookId?.trim() || `bk_${(meta.contentHash || meta.pathHash).slice(0, 24)}`;
}

async function updateThumbnailPath(existing: CoverThumbnailRecord, sourcePathKey?: string) {
  if (!sourcePathKey || sourcePathKey === existing.sourcePathKey) return existing;
  const patched = { ...existing, sourcePathKey };
  await putCoverThumbnail(patched);
  return patched;
}

async function deleteStaleThumbnail({ bookId, revision, updatedAt }: CoverThumbnailRecord) {
  const db = await getFolioDB();
  const tx = db.transaction('coverThumbnails', 'readwrite');
  const current = await tx.store.get(bookId);
  const stale = current?.updatedAt === updatedAt && current.revision === revision;
  if (stale) await tx.store.delete(bookId);
  await tx.done;
  if (stale) notifyCoverThumbnailsUpdated();
}

export async function ensureCoverThumbnailFromBlob(
  bookId: string,
  sourceBlob: Blob,
  options?: CoverThumbnailOptions
): Promise<CoverThumbnailRecord | null> {
  const id = bookId.trim();
  if (!id) return null;
  return ensureCoverThumbnail(id, sourceBlob, await getCoverThumbnail(id), options);
}

interface CoverThumbnailOptions {
  force?: boolean;
  sourcePathKey?: string;
  decode?: (blob: Blob) => Promise<DecodedCoverSource | null>;
}

async function ensureCoverThumbnail(
  id: string,
  sourceBlob: Blob,
  existing: CoverThumbnailRecord | undefined,
  options?: CoverThumbnailOptions
): Promise<CoverThumbnailRecord | null> {
  const normalizedSourcePathKey = options?.sourcePathKey?.trim().toLowerCase() || undefined;

  if (existing && !options?.force) {
    return updateThumbnailPath(existing, normalizedSourcePathKey);
  }

  let decodeFailed = false;
  const generated = await generateCoverThumbnailBlob(sourceBlob, {
    decode: async (blob) => {
      const decoded = await (options?.decode ?? decodeCoverBlob)(blob);
      decodeFailed = !decoded;
      return decoded;
    },
  });
  if (!generated) {
    if (decodeFailed && existing) await deleteStaleThumbnail(existing);
    return null;
  }

  const record: CoverThumbnailRecord = {
    bookId: id,
    ...(normalizedSourcePathKey ? { sourcePathKey: normalizedSourcePathKey } : {}),
    blob: generated.blob,
    mimeType: generated.mimeType,
    width: generated.width,
    height: generated.height,
    updatedAt: Date.now(),
  };
  await putCoverThumbnail(record);
  return record;
}

export async function deleteCoverThumbnailForBook(params: {
  bookId?: string;
  pathHash?: string;
  sourcePathKey?: string;
}): Promise<void> {
  if (params.bookId) {
    await deleteCoverThumbnail(params.bookId).catch(() => {});
  }
  if (params.pathHash && params.pathHash !== params.bookId) {
    await deleteCoverThumbnail(params.pathHash).catch(() => {});
  }
  if (params.sourcePathKey) {
    await deleteCoverThumbnailsBySourcePathKey(params.sourcePathKey).catch(() => {});
  }
}

export function resolveCloudSourcePathKey(params: {
  sourceId?: string;
  relativePath?: string;
  sourceUri?: string;
}): string | undefined {
  const sourceId = params.sourceId?.trim();
  if (!sourceId) return undefined;
  const parsed = params.sourceUri ? parseSourceUri(params.sourceUri) : null;
  let rel = params.relativePath ? stripLocalCloudCachePrefix(params.relativePath) : '';
  if (!rel && params.sourceUri) {
    if (parsed?.relativePath) {
      rel = stripLocalCloudCachePrefix(parsed.relativePath);
    }
  }
  const clean = rel.replace(/^\/+/, '').toLowerCase();
  return clean
    ? `${cloudThumbnailSourceId(sourceId, parsed?.providerType, parsed?.accountLabel)}:${clean}`
    : undefined;
}

export async function syncUpdatedBookCoverThumbnail(params: {
  meta: Pick<BookMetadata, 'pathHash' | 'coverAssetId' | 'syncBookId' | 'contentHash'>;
  prevMeta?: Pick<BookMetadata, 'pathHash' | 'syncBookId' | 'contentHash'>;
  sourcePathKey?: string;
  fallbackCoverBlob?: Blob | null;
}): Promise<CoverThumbnailRecord | null> {
  const coverBookId = resolveCanonicalBookThumbnailId(params.meta);
  if (params.prevMeta) {
    const prevBookId = resolveCanonicalBookThumbnailId(params.prevMeta);
    if (prevBookId && prevBookId !== coverBookId) {
      await deleteCoverThumbnail(prevBookId).catch(() => {});
    }
    if (params.prevMeta.pathHash && params.prevMeta.pathHash !== coverBookId) {
      await deleteCoverThumbnail(params.prevMeta.pathHash).catch(() => {});
    }
  }
  if (params.sourcePathKey) {
    await deleteCoverThumbnailsBySourcePathKey(params.sourcePathKey, coverBookId).catch(() => {});
  }

  if (params.meta.coverAssetId) {
    return ensureCoverThumbnailForBook(params.meta, coverBookId, {
      force: true,
      sourcePathKey: params.sourcePathKey,
    }).catch(() => null);
  }
  if (params.fallbackCoverBlob) {
    return ensureCoverThumbnailFromBlob(coverBookId, params.fallbackCoverBlob, {
      force: true,
      sourcePathKey: params.sourcePathKey,
    }).catch(() => null);
  }

  // New version explicitly has no cover -> remove any stale thumbnail from the prior edition
  await deleteCoverThumbnailForBook({
    bookId: coverBookId,
    pathHash: params.meta.pathHash,
    sourcePathKey: params.sourcePathKey,
  }).catch(() => {});
  return null;
}

/**
 * Generates and stores a persistent lossy cover thumbnail under `canonicalBookId`
 * from the book's extracted cover asset if one is not already stored.
 */
export async function ensureCoverThumbnailForBook(
  meta: Pick<BookMetadata, 'pathHash' | 'coverAssetId' | 'syncBookId' | 'contentHash'>,
  canonicalBookId?: string,
  options?: { force?: boolean; sourcePathKey?: string }
): Promise<CoverThumbnailRecord | null> {
  if (!meta.coverAssetId) return null;
  const bookId = canonicalBookId?.trim() || resolveCanonicalBookThumbnailId(meta);
  if (!bookId) return null;

  // Snapshot the thumbnail before reading the asset so a concurrent update survives cleanup.
  const existing = options?.force ? await getCoverThumbnail(bookId) : undefined;
  const asset = await getAsset(meta.pathHash, meta.coverAssetId);
  if (!asset?.blob) {
    if (existing) await deleteStaleThumbnail(existing);
    return null;
  }

  return ensureCoverThumbnail(
    bookId,
    asset.blob,
    options?.force ? existing : await getCoverThumbnail(bookId),
    options
  );
}
