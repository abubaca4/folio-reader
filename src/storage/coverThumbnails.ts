import type { BookMetadata } from '@/types/book';
import {
  type CoverThumbnailRecord,
  getAsset,
  getCoverThumbnail,
  putCoverThumbnail,
} from './db';

const coverThumbnailListeners = new Set<() => void>();

export function subscribeCoverThumbnailsUpdated(listener: () => void): () => void {
  coverThumbnailListeners.add(listener);
  return () => {
    coverThumbnailListeners.delete(listener);
  };
}

export function notifyCoverThumbnailsUpdated(): void {
  for (const listener of coverThumbnailListeners) {
    listener();
  }
}

export const MAX_COVER_THUMB_WIDTH = 160;
export const MAX_COVER_THUMB_HEIGHT = 240;
export const WEBP_THUMB_QUALITY = 0.78;
export const JPEG_THUMB_QUALITY = 0.8;

export interface DecodedCoverSource {
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, w: number, h: number) => void;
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
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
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
  const decoded = await (options?.decode ? options.decode(sourceBlob) : decodeCoverBlob(sourceBlob));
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
    if ('imageSmoothingEnabled' in ctx) {
      ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ctx) {
        ctx.imageSmoothingQuality = 'high';
      }
    }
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
  return (
    meta.syncBookId?.trim() ||
    `bk_${(meta.contentHash || meta.pathHash).slice(0, 24)}`
  );
}

export async function ensureCoverThumbnailFromBlob(
  bookId: string,
  sourceBlob: Blob,
  options?: {
    force?: boolean;
    sourcePathKey?: string;
    decode?: (blob: Blob) => Promise<DecodedCoverSource | null>;
  }
): Promise<CoverThumbnailRecord | null> {
  const id = bookId.trim();
  if (!id) return null;

  const normalizedSourcePathKey = options?.sourcePathKey?.trim().toLowerCase() || undefined;

  if (!options?.force) {
    const existing = await getCoverThumbnail(id);
    if (existing) {
      if (normalizedSourcePathKey && existing.sourcePathKey !== normalizedSourcePathKey) {
        const patched: CoverThumbnailRecord = {
          ...existing,
          sourcePathKey: normalizedSourcePathKey,
        };
        await putCoverThumbnail(patched);
        notifyCoverThumbnailsUpdated();
        return patched;
      }
      return existing;
    }
  }

  const generated = await generateCoverThumbnailBlob(
    sourceBlob,
    options?.decode ? { decode: options.decode } : undefined
  );
  if (!generated) return null;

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
  notifyCoverThumbnailsUpdated();
  return record;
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

  const asset = await getAsset(meta.pathHash, meta.coverAssetId);
  if (!asset?.blob) return null;

  return ensureCoverThumbnailFromBlob(bookId, asset.blob, options);
}
