/**
 * Clamps the vertical scroll-linked chrome offset between 0 and `maxOffset`
 * proportionally to scroll deltas so top bars collapse and reveal smoothly.
 */
export function computeNextHeaderOffset(
  currentOffset: number,
  scrollDelta: number,
  maxOffset: number,
  currentScrollTop = Number.POSITIVE_INFINITY
): number {
  const limit = Math.max(0, maxOffset);
  if (limit === 0) return 0;
  if (currentScrollTop <= 2) return 0;
  if (!Number.isFinite(scrollDelta)) return Math.max(0, Math.min(limit, currentOffset));
  return Math.max(0, Math.min(limit, currentOffset + scrollDelta));
}

/**
 * Clamps a requested desktop column width to the available CSS viewport width.
 */
export function clampColumnWidthPx(
  requestedPx: number,
  viewportWidthPx: number,
  minPx = 400
): number {
  const maxAllowed = Math.max(minPx, Math.floor(viewportWidthPx));
  const safeReq = Number.isFinite(requestedPx) ? requestedPx : minPx;
  return Math.max(minPx, Math.min(maxAllowed, Math.round(safeReq)));
}

export function getDocumentScrollY(): number {
  if (typeof window === 'undefined') return 0;
  return Math.max(0, window.scrollY || document.documentElement?.scrollTop || 0);
}

export function setDocumentScrollY(top: number): void {
  if (typeof window === 'undefined') return;
  const targetY = Math.max(0, Math.round(top));
  if (typeof window.scrollTo === 'function') {
    window.scrollTo({ top: targetY, behavior: 'auto' });
  }
  if (document.documentElement) {
    document.documentElement.scrollTop = targetY;
  }
}

export function scrollDocumentBy(deltaY: number, behavior: ScrollBehavior = 'smooth'): void {
  if (typeof window === 'undefined') return;
  if (typeof window.scrollBy === 'function') {
    window.scrollBy({ top: deltaY, behavior });
    return;
  }
  setDocumentScrollY(getDocumentScrollY() + deltaY);
}

/**
 * Clamps a measured layout size to the physical screen size in CSS pixels at
 * the current visual scale. Mobile browsers can transiently report a much
 * taller viewport (e.g. Firefox Android full-page screenshots expand the
 * viewport to the whole document and may not restore it for the tab), which
 * would otherwise paginate against a taller-than-screen page.
 */
const EXPANDED_VIEWPORT_FACTOR = 2;

export function clampToScreenSize(width: number, height: number): [number, number] {
  if (typeof window === 'undefined' || typeof screen === 'undefined') return [width, height];
  const scale = window.visualViewport?.scale || 1;
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const maxWidth = screen.width > 0 ? screen.width / safeScale : width;
  const maxHeight = screen.height > 0 ? screen.height / safeScale : height;
  // Only clamp sizes beyond EXPANDED_VIEWPORT_FACTOR× the physical screen
  // (browser-expanded viewport from full-page screenshots). Lagging
  // screen/visualViewport reports during fullscreen transitions must not
  // truncate the measured stage height — that stranded the old column
  // layout at a too-tall/short page size after exiting fullscreen.
  return [
    width > maxWidth * EXPANDED_VIEWPORT_FACTOR ? maxWidth : width,
    height > maxHeight * EXPANDED_VIEWPORT_FACTOR ? maxHeight : height,
  ];
}

export function getDocumentViewportHeight(): number {
  if (typeof window === 'undefined') return 600;
  return window.innerHeight || document.documentElement?.clientHeight || 600;
}

export function getDocumentMaxScroll(): number {
  if (typeof document === 'undefined') return 0;
  const docH = Math.max(
    document.documentElement?.scrollHeight ?? 0,
    document.body?.scrollHeight ?? 0
  );
  return Math.max(0, docH - getDocumentViewportHeight());
}
