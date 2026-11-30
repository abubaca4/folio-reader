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

export function resolveTapZoneFromPoint(
  rect: DOMRect,
  clientX: number,
  clientY: number
): TapZoneKey | null {
  const relX = clientX - rect.left;
  const relY = clientY - rect.top;
  if (rect.width <= 0 || rect.height <= 0) return null;
  if (relX < 0 || relY < 0 || relX > rect.width || relY > rect.height) return null;

  const col =
    relX < rect.width / 3 ? 'Left' : relX > (rect.width * 2) / 3 ? 'Right' : 'Center';
  const row =
    relY < rect.height / 3 ? 'top' : relY > (rect.height * 2) / 3 ? 'bottom' : 'middle';
  return `${row}${col}` as TapZoneKey;
}
