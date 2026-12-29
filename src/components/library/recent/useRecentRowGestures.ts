import { useRef } from 'preact/hooks';
import { type UnifiedHistoryItem } from '@/components/library/recentHistory';
import type { JSX } from 'preact';

export function useRecentRowGestures() {
  const longPressTimerRef = useRef<number | null>(null);
  const longPressPointRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextClickRef = useRef(false);
  const clearLongPressTimer = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressPointRef.current = null;
  };

  function rowGestures(
    item: UnifiedHistoryItem,
    onOpen: (item: UnifiedHistoryItem) => void,
    onActions: (item: UnifiedHistoryItem) => void
  ): JSX.IntrinsicElements['li'] {
    return {
      onClick: (e) => {
        if (e.detail !== 0 && suppressNextClickRef.current) {
          suppressNextClickRef.current = false;
          return;
        }
        onOpen(item);
      },
      onContextMenu: (e) => {
        e.preventDefault();
        onActions(item);
      },
      onTouchStart: (e) => {
        suppressNextClickRef.current = false;
        if (e.touches.length !== 1) {
          clearLongPressTimer();
          return;
        }
        const t0 = e.touches[0]!;
        longPressPointRef.current = { x: t0.clientX, y: t0.clientY };
        longPressTimerRef.current = window.setTimeout(() => {
          suppressNextClickRef.current = true;
          onActions(item);
          clearLongPressTimer();
        }, 420);
      },
      onTouchMove: (e) => {
        if (!longPressPointRef.current || e.touches.length !== 1) {
          clearLongPressTimer();
          return;
        }
        const t0 = e.touches[0]!;
        if (
          Math.hypot(
            t0.clientX - longPressPointRef.current.x,
            t0.clientY - longPressPointRef.current.y
          ) > 10
        ) {
          clearLongPressTimer();
        }
      },
      onTouchEnd: () => clearLongPressTimer(),
      onTouchCancel: () => clearLongPressTimer(),
    };
  }
  return rowGestures;
}
