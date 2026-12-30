import { normalizeExternalImageUrl } from '@/parsers/core/externalImages';
import { fetchExternalRaster } from './rasterImage';

const MAX_ACTIVE = 2;
const MAX_MOUNTED = 8;
const MAX_MOUNTED_BYTES = 8 * 1024 * 1024;
const MAX_MOUNTED_PIXELS = 8_000_000;
const DEADLINE_MS = 8000;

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

/** Share one request queue and resource budget across the sections of a reader surface. */
export function createExternalImageQueue(selector: string) {
  const pending = new Set<ImageRequest>();
  let active = 0;
  let mounted = 0;
  let mountedBytes = 0;
  let mountedPixels = 0;

  const load = async (request: ImageRequest) => {
    const { controller, marker } = request;
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), DEADLINE_MS);
    let revealed = false;
    try {
      const raster = await fetchExternalRaster(request.url, signal);
      if (!raster || signal.aborted) return;
      if (
        mountedBytes + raster.blob.size > MAX_MOUNTED_BYTES ||
        mountedPixels + raster.pixels > MAX_MOUNTED_PIXELS
      )
        return;

      const img = marker.ownerDocument.createElement('img');
      const url = URL.createObjectURL(raster.blob);
      const fallback = marker.ownerDocument.createElement('span');
      fallback.hidden = true;
      mountedBytes += raster.blob.size;
      mountedPixels += raster.pixels;
      request.release = () => {
        img.remove();
        img.removeAttribute('src');
        fallback.replaceWith(...fallback.childNodes);
        URL.revokeObjectURL(url);
        mountedBytes -= raster.blob.size;
        mountedPixels -= raster.pixels;
        delete request.release;
      };

      if (!(await waitForImage(img, url, signal)) || signal.aborted || !marker.isConnected) return;
      img.alt = marker.textContent ?? '';
      img.dataset.externalImageLoaded = '';
      img.width = img.naturalWidth;
      img.height = img.naturalHeight;
      request.present(marker, () => {
        // Keep the marker and its text inside the block for fragments and character offsets.
        fallback.append(...marker.childNodes);
        marker.append(fallback, img);
        revealed = true;
      });
    } finally {
      clearTimeout(timeout);
      controller.abort();
      if (!revealed) request.release?.();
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
    for (const marker of section.querySelectorAll<HTMLSpanElement>(selector)) {
      if (mounted >= MAX_MOUNTED) break;
      const url = normalizeExternalImageUrl(marker.dataset.externalImage ?? marker.dataset.mdImage);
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
      requests.length = 0;
    };
  };
}
