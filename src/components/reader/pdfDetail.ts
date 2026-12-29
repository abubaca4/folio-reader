import type { PDFPageProxy, RenderTask } from 'pdfjs-dist';

export function pageZoomLimits(
  width: number,
  height: number,
  availableWidth: number,
  availableHeight: number
) {
  const fitWidth = availableWidth / width;
  const fit = Math.min(fitWidth, availableHeight / height);
  const widthZoom = fitWidth / fit;
  const tall = height >= 2.5 * width;
  // A phone may require more than four screen widths for tiny diagram labels.
  const maxZoom = tall ? Math.min(256, Math.max(widthZoom * 4, 8 / fit)) : widthZoom * 4;
  return {
    fit,
    widthZoom,
    defaultZoom: tall ? widthZoom : 1,
    maxZoom: Math.max(5, widthZoom, maxZoom),
  };
}

// Keep the full-page preview visible while sharpening only the current window.
// The margin absorbs small scrolls. The previous detail stays until its replacement is ready.
export function sharpenPdf(
  viewport: HTMLElement,
  wrapper: HTMLElement,
  page: PDFPageProxy,
  { scale, width, height }: { scale: number; width: number; height: number },
  previewDensity: number
) {
  let frame = 0;
  let job: RenderTask | undefined;
  let current: HTMLCanvasElement | undefined;
  let area: { x: number; y: number; right: number; bottom: number } | undefined;
  let disposed = false;
  const update = () => {
    frame = 0;
    if (disposed || job) return;
    const rect = wrapper.getBoundingClientRect();
    const view = viewport.getBoundingClientRect();
    const x = Math.max(0, Math.floor(view.left - rect.left));
    const y = Math.max(0, Math.floor(view.top - rect.top));
    const right = Math.min(width, Math.ceil(view.left + viewport.clientWidth - rect.left));
    const bottom = Math.min(height, Math.ceil(view.top + viewport.clientHeight - rect.top));
    if (
      x >= right ||
      y >= bottom ||
      (area && x >= area.x && y >= area.y && right <= area.right && bottom <= area.bottom)
    )
      return;
    const padX = Math.ceil((right - x) / 6);
    const padY = Math.ceil((bottom - y) / 6);
    const left = Math.max(0, x - padX);
    const top = Math.max(0, y - padY);
    const w = Math.min(width, right + padX) - left;
    const h = Math.min(height, bottom + padY) - top;
    const density = Math.min(
      window.devicePixelRatio || 1,
      Math.sqrt(6_000_000 / (w * h)),
      8192 / Math.max(w, h)
    );
    if (density <= previewDensity * 1.05) return;
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-detail';
    canvas.width = Math.ceil(w * density);
    canvas.height = Math.ceil(h * density);
    Object.assign(canvas.style, {
      left: left + 'px',
      top: top + 'px',
      width: w + 'px',
      height: h + 'px',
    });
    const detail = page.getViewport({
      scale: scale * density,
      offsetX: -left * density,
      offsetY: -top * density,
    });
    job = page.render({ canvas, viewport: detail });
    void job.promise
      .then(() => {
        if (disposed) return;
        current?.remove();
        wrapper.append(canvas);
        current = canvas;
        area = { x: left, y: top, right: left + w, bottom: top + h };
        job = undefined;
        schedule();
      })
      .catch(() => {
        job = undefined;
      });
  };
  const schedule = () => {
    if (!disposed && !frame && !job) frame = requestAnimationFrame(update);
  };
  viewport.addEventListener('scroll', schedule, { passive: true });
  schedule();
  return () => {
    disposed = true;
    viewport.removeEventListener('scroll', schedule);
    cancelAnimationFrame(frame);
    job?.cancel();
    current?.remove();
  };
}
