import { fetchMarkdownRaster } from './rasterImage';

const MAX_ACTIVE = 2;
const MAX_MOUNTED = 8;
const MAX_MOUNTED_BYTES = 8 * 1024 * 1024;
const MAX_MOUNTED_PIXELS = 8_000_000;
const DEADLINE_MS = 8000;

function externalImageUrl(value: string | undefined) {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    // Leave the alternative text for unusable URLs.
  }
}

function waitForImage(img: HTMLImageElement, url: string, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    img.addEventListener('load', () => resolve(img.naturalWidth > 0), { once: true, signal });
    img.addEventListener('error', () => resolve(false), { once: true, signal });
    signal.addEventListener('abort', () => resolve(false), { once: true });
    img.src = url;
  });
}

type PresentImage = (marker: HTMLSpanElement, reveal: () => void) => void;

interface ImageRequest {
  marker: HTMLSpanElement;
  url: string;
  controller: AbortController;
  present: PresentImage;
  release?: () => void;
}

/** Share one request queue and resource budget across the mounted sections of a Markdown reader. */
export function createMarkdownImageLoader() {
  const pending = new Set<ImageRequest>();
  let active = 0;
  let mounted = 0;
  let mountedBytes = 0;
  let mountedPixels = 0;

  const load = async (request: ImageRequest) => {
    const { controller, marker } = request;
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), DEADLINE_MS);
    try {
      const raster = await fetchMarkdownRaster(request.url, signal);
      if (!raster || signal.aborted) return;
      if (
        mountedBytes + raster.blob.size > MAX_MOUNTED_BYTES ||
        mountedPixels + raster.pixels > MAX_MOUNTED_PIXELS
      )
        return;

      const img = marker.ownerDocument.createElement('img');
      const url = URL.createObjectURL(raster.blob);
      mountedBytes += raster.blob.size;
      mountedPixels += raster.pixels;
      request.release = () => {
        img.remove();
        img.removeAttribute('src');
        marker.hidden = false;
        URL.revokeObjectURL(url);
        mountedBytes -= raster.blob.size;
        mountedPixels -= raster.pixels;
        delete request.release;
      };

      if (!(await waitForImage(img, url, signal)) || signal.aborted || !marker.isConnected) return;
      img.alt = marker.textContent ?? '';
      img.dataset.mdLoadedImage = '';
      img.width = img.naturalWidth;
      img.height = img.naturalHeight;
      request.present(marker, () => {
        marker.after(img);
        // Keep the text node in place for stored character offsets and heading context.
        marker.hidden = true;
      });
    } finally {
      clearTimeout(timeout);
      controller.abort();
      if (!marker.hidden) request.release?.();
    }
  };

  const drain = () => {
    for (const request of pending) {
      if (active >= MAX_ACTIVE) break;
      active++;
      pending.delete(request);
      void load(request)
        .catch(() => undefined)
        .finally(() => {
          active--;
          drain();
        });
    }
  };

  return (section: HTMLElement, present: PresentImage) => {
    const requests: ImageRequest[] = [];
    for (const marker of section.querySelectorAll<HTMLSpanElement>('span[data-md-image]')) {
      if (mounted >= MAX_MOUNTED) break;
      const url = externalImageUrl(marker.dataset.mdImage);
      if (!url) continue;
      const request = { marker, url, controller: new AbortController(), present };
      requests.push(request);
      pending.add(request);
      mounted++;
    }
    drain();
    return () => {
      for (const request of requests) {
        pending.delete(request);
        request.controller.abort();
        request.release?.();
        mounted--;
      }
    };
  };
}
