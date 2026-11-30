import type { TapZoneKey } from '@/types/reader';

export function isTouchOrMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.innerWidth < 768 ||
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
  );
}

export function isInteractiveOrSelectionTap(target: HTMLElement | null): boolean {
  if (
    target?.closest(
      'a[href], a[data-footnote], button, input, select, textarea, label, [role="button"], [role="link"]'
    )
  ) {
    return true;
  }
  if (typeof window !== 'undefined') {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
      return true;
    }
  }
  return false;
}

export interface ViewportRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function getVisibleReadingRect(
  rect: ViewportRectLike,
  topChromeInset = 0
): ViewportRectLike {
  const inset = Math.max(0, Math.min(rect.height, topChromeInset));
  return {
    left: rect.left,
    top: rect.top + inset,
    width: rect.width,
    height: Math.max(0, rect.height - inset),
  };
}

export function resolveTapZoneFromPoint(
  rect: ViewportRectLike,
  clientX: number,
  clientY: number,
  topChromeInset = 0
): TapZoneKey | null {
  const visible = getVisibleReadingRect(rect, topChromeInset);
  if (visible.width <= 0 || visible.height <= 0) return null;

  const relX = (clientX - visible.left) / visible.width;
  const relY = (clientY - visible.top) / visible.height;
  if (relX < 0 || relY < 0 || relX > 1 || relY > 1) return null;

  const col = relX < 1 / 3 ? 'Left' : relX > 2 / 3 ? 'Right' : 'Center';
  const row = relY < 1 / 3 ? 'top' : relY > 2 / 3 ? 'bottom' : 'middle';
  return `${row}${col}` as TapZoneKey;
}
