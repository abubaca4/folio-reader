import { useEffect, useLayoutEffect } from 'preact/hooks';
import { getDocumentScrollY } from '@/reader/scrollChrome';
import type { ReadingAnchor } from '@/types/book';
import type { ReaderLocationUpdate, TapZoneKey } from '@/types/reader';
import type { PaginatedTarget } from '../PaginatedView';

export interface ScrollViewProps {
  onLocationChange: (loc: ReaderLocationUpdate) => void;
  onOpenFootnote: (noteId: string) => void;
  onTapZone?: (zone: TapZoneKey) => void;
  anchorCaptureRef?: { current: (() => ReadingAnchor | null) | null };
  onScrollDelta?: (deltaY: number, scrollTop: number) => void;
  getTopChromeInset?: () => number;
  getBottomChromeInset?: () => number;
}

// At the end of a chapter the browser may clamp the requested scroll position.
// A different line wrap can also put more words before the target. Preserve
// the original character until input cancels alignment or the document moves.
export function retainedScrollAnchor(
  target: PaginatedTarget | null,
  lastScrollY: number,
  preserveTarget = false
) {
  return target && (preserveTarget || target.retainAnchor) && lastScrollY === getDocumentScrollY()
    ? target.anchor
    : undefined;
}

const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

export function useScrollIntent(
  viewportRef: { current: HTMLElement | null },
  cancelTarget: () => void
): void {
  useEffect(() => {
    const belongsToReader = (target: EventTarget | null) =>
      target === window ||
      target === document ||
      target === document.body ||
      target === document.documentElement ||
      (target instanceof Node && viewportRef.current?.contains(target));
    const onScrollGesture = (event: Event) => {
      if (event.type === 'wheel' && event.defaultPrevented) return;
      if (belongsToReader(event.target)) cancelTarget();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        scrollKeys.has(event.key) &&
        belongsToReader(event.target) &&
        !(
          event.target instanceof Element &&
          event.target.closest('input, select, textarea, button, [contenteditable]')
        )
      ) {
        cancelTarget();
      }
    };
    let pointer: { id: number; x: number; y: number } | null = null;
    const onPointerDown = (event: PointerEvent) => {
      if (belongsToReader(event.target)) {
        pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
      }
    };
    const onPointerMove = (event: PointerEvent) => {
      if (
        pointer &&
        event.pointerId === pointer.id &&
        Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 10
      ) {
        pointer = null;
        cancelTarget();
      }
    };
    const onPointerEnd = () => {
      pointer = null;
    };
    window.addEventListener('wheel', onScrollGesture, { passive: true });
    window.addEventListener('touchmove', onScrollGesture, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onPointerEnd, { passive: true });
    window.addEventListener('pointercancel', onPointerEnd, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('wheel', onScrollGesture);
      window.removeEventListener('touchmove', onScrollGesture);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [viewportRef, cancelTarget]);
}

export function useScrollAlignment(
  scrollerRef: { current: HTMLElement | null },
  alignmentFrameRef: { current: number | null },
  scheduleAlignment: () => void
) {
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleAlignment);
    observer?.observe(scroller, { box: 'border-box' });
    window.addEventListener('resize', scheduleAlignment);
    window.visualViewport?.addEventListener('resize', scheduleAlignment);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', scheduleAlignment);
      window.visualViewport?.removeEventListener('resize', scheduleAlignment);
      if (alignmentFrameRef.current !== null) {
        cancelAnimationFrame(alignmentFrameRef.current);
        alignmentFrameRef.current = null;
      }
    };
  }, [scrollerRef, alignmentFrameRef, scheduleAlignment]);
}

export function useWindowScrollListener(handleWindowScrollRef: { current: () => void }) {
  useEffect(() => {
    const onScroll = () => handleWindowScrollRef.current();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [handleWindowScrollRef]);
}

export function useScrollFrameCleanup(rafPendingRef: { current: number | null }) {
  useEffect(() => {
    return () => {
      if (rafPendingRef.current !== null) {
        cancelAnimationFrame(rafPendingRef.current);
        rafPendingRef.current = null;
      }
    };
  }, [rafPendingRef]);
}
