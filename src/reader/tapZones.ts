import type { TapZoneKey } from '@/types/reader';

export function isTouchOrMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.innerWidth < 768 ||
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
  );
}

export function handleFootnoteClick(
  event: MouseEvent,
  target: HTMLElement | null,
  openFootnote: (id: string) => void
): boolean {
  const link = target?.closest('a[data-footnote]');
  if (!link) return false;
  event.preventDefault();
  event.stopPropagation();
  const id = link.getAttribute('data-footnote');
  if (id) openFootnote(id);
  return true;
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

export function resolveScrollViewportTapZone(
  scrollerRect: DOMRect | (ViewportRectLike & { bottom?: number }),
  viewportHeight: number,
  clientX: number,
  clientY: number,
  topChromeInset = 0,
  bottomChromeInset = 0
): TapZoneKey | null {
  const scrollerBottom =
    'bottom' in scrollerRect && typeof scrollerRect.bottom === 'number'
      ? scrollerRect.bottom
      : scrollerRect.top + scrollerRect.height;
  const clippedTop = Math.max(0, scrollerRect.top);
  const visibleBottom = Math.min(scrollerBottom, Math.max(0, viewportHeight - bottomChromeInset));
  const clippedHeight = Math.max(0, visibleBottom - clippedTop);
  const adjustedTopInset = Math.max(0, topChromeInset - clippedTop);
  return resolveTapZoneFromPoint(
    {
      left: scrollerRect.left,
      top: clippedTop,
      width: scrollerRect.width,
      height: clippedHeight,
    },
    clientX,
    clientY,
    adjustedTopInset
  );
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
