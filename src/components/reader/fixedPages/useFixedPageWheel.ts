import { useLayoutEffect, useRef } from 'preact/hooks';
import type { ZoomPoint } from './useFixedPageRender';

const WHEEL_TURN_INTERVAL = 280;
const WHEEL_PAN_IDLE = 150;

export function useFixedPageWheel({
  viewport,
  surface,
  zoomPoint,
  index,
  chapterCount,
  onPage,
  changeZoom,
}: {
  viewport: { current: HTMLDivElement | null };
  surface: { current: HTMLDivElement | null };
  zoomPoint: { current: ZoomPoint | null };
  index: number;
  chapterCount: number;
  onPage: (index: number) => void;
  changeZoom: (factor: number, atPointer: boolean) => void;
}) {
  const wheelGesture = useRef({ lastAt: -Infinity, lastTurnAt: -Infinity, panned: false });

  useLayoutEffect(() => {
    const el = viewport.current!;
    const wheel = (event: WheelEvent) => {
      const delta = event.deltaY;
      if (!Number.isFinite(delta) || delta === 0) return;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        zoomPoint.current = pointUnderWheel(event, el, surface.current);
        changeZoom(delta < 0 ? 1.2 : 1 / 1.2, true);
        return;
      }
      if (isHorizontalWheel(event, delta)) return;

      const now = Date.now();
      const gesture = wheelGesture.current;
      updateGestureTime(gesture, now);
      const down = delta > 0;
      if (canPan(el, down)) {
        gesture.panned = true;
        return;
      }

      if (Math.abs(wheelDeltaPixels(event, delta)) < 18) return;

      event.preventDefault();
      // Finish the current pan gesture before turning from the page edge.
      if (gesture.panned || now - gesture.lastTurnAt < WHEEL_TURN_INTERVAL) return;
      const next = index + (down ? 1 : -1);
      if (next < 0 || next >= chapterCount) return;
      gesture.lastTurnAt = now;
      onPage(next);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [index, chapterCount, onPage, changeZoom, viewport, surface, zoomPoint]);
}

function pointUnderWheel(
  event: WheelEvent,
  el: HTMLDivElement,
  surface: HTMLDivElement | null
): ZoomPoint | null {
  const page = surface?.firstElementChild?.getBoundingClientRect();
  if (
    page &&
    event.clientX >= page.left &&
    event.clientX <= page.right &&
    event.clientY >= page.top &&
    event.clientY <= page.bottom &&
    page.width &&
    page.height
  ) {
    const rect = el.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      u: (event.clientX - page.left) / page.width,
      v: (event.clientY - page.top) / page.height,
    };
  }
  return null;
}

function isHorizontalWheel(event: WheelEvent, delta: number): boolean {
  return event.shiftKey || event.altKey || Math.abs(event.deltaX) > Math.abs(delta) * 1.5;
}

function wheelDeltaPixels(event: WheelEvent, delta: number): number {
  if (event.deltaMode === 1) return delta * 16;
  if (event.deltaMode === 2) return delta * 400;
  return delta;
}

function canPan(el: HTMLElement, down: boolean) {
  const maxScrollTop = el.scrollHeight - el.clientHeight;
  return down ? el.scrollTop < maxScrollTop - 1 : el.scrollTop > 1;
}

function updateGestureTime(gesture: { lastAt: number; panned: boolean }, now: number) {
  if (now - gesture.lastAt >= WHEEL_PAN_IDLE) gesture.panned = false;
  gesture.lastAt = now;
}
