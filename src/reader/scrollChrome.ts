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
