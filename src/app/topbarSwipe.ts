import { useRef } from 'preact/hooks';
import { type AppRoute, navigateTo } from '@/router/hashRouter';

const TOPBAR_TAB_ORDER: AppRoute['name'][] = ['library', 'reader', 'settings'];

export function resolveTopbarSwipeTab(
  currentTab: AppRoute['name'],
  dx: number,
  dy: number
): AppRoute['name'] | null {
  if (Math.abs(dx) < 50 || Math.abs(dx) <= Math.abs(dy) * 1.5) {
    return null;
  }
  const idx = TOPBAR_TAB_ORDER.indexOf(currentTab);
  if (idx < 0) return null;
  // Swiping left (dx < 0) moves to next tab; swiping right (dx > 0) moves to previous tab.
  const step = dx < 0 ? 1 : -1;
  const nextIdx = Math.max(0, Math.min(TOPBAR_TAB_ORDER.length - 1, idx + step));
  return nextIdx !== idx ? TOPBAR_TAB_ORDER[nextIdx]! : null;
}

export function useTopbarSwipe(routeName: AppRoute['name']) {
  const topbarTouchRef = useRef<{ x: number; y: number } | null>(null);
  const handleTopbarTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1) {
      topbarTouchRef.current = null;
      return;
    }
    const t0 = e.touches[0]!;
    topbarTouchRef.current = { x: t0.clientX, y: t0.clientY };
  };

  const handleTopbarTouchEnd = (e: TouchEvent) => {
    const start = topbarTouchRef.current;
    topbarTouchRef.current = null;
    if (!start || e.changedTouches.length !== 1) return;
    const t0 = e.changedTouches[0]!;
    const dx = t0.clientX - start.x;
    const dy = t0.clientY - start.y;
    const nextTab = resolveTopbarSwipeTab(routeName, dx, dy);
    if (nextTab) {
      navigateTo({ name: nextTab });
    }
  };
  return { onTouchStart: handleTopbarTouchStart, onTouchEnd: handleTopbarTouchEnd };
}
