import { useRef } from 'preact/hooks';
import { getDocumentViewportHeight } from '@/reader/scrollChrome';
import {
  handleFootnoteClick,
  isInteractiveOrSelectionTap,
  isTouchOrMobileViewport,
  resolveScrollViewportTapZone,
} from '@/reader/tapZones';
import { useTouchLongPressSelection } from '@/reader/useTouchLongPressSelection';
import type { ScrollViewProps } from '../useScrollIntent';

type TapOptions = Pick<
  ScrollViewProps,
  'onOpenFootnote' | 'onTapZone' | 'getTopChromeInset' | 'getBottomChromeInset'
> & { enableTapZones: boolean };

export function useScrollInteractions(
  scrollerRef: { current: HTMLDivElement | null },
  selectionRef: { current: HTMLDivElement | null },
  { enableTapZones, onOpenFootnote, onTapZone, getTopChromeInset, getBottomChromeInset }: TapOptions
) {
  const touchTapRef = useRef({ x: 0, y: 0, moved: false, multi: false });
  const suppressClickUntilRef = useRef(0);
  const longPress = useTouchLongPressSelection(selectionRef);

  const handleTouchStart = (e: TouchEvent) => {
    longPress.handleTouchStart(e);
    if (e.touches.length !== 1) {
      touchTapRef.current.multi = true;
      return;
    }
    const t0 = e.touches[0]!;
    touchTapRef.current = { x: t0.clientX, y: t0.clientY, moved: false, multi: false };
  };

  const handleTouchMove = (e: TouchEvent) => {
    longPress.handleTouchMove(e);
    if (touchTapRef.current.moved || e.touches.length !== 1) return;
    const t0 = e.touches[0]!;
    if (Math.hypot(t0.clientX - touchTapRef.current.x, t0.clientY - touchTapRef.current.y) > 10) {
      touchTapRef.current.moved = true;
    }
  };

  const handleTouchEnd = () => {
    longPress.handleTouchEnd();
    if (touchTapRef.current.moved || touchTapRef.current.multi) {
      suppressClickUntilRef.current = Date.now() + 350;
    }
  };

  const handleClick = (e: MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (handleFootnoteClick(e, target, onOpenFootnote)) return;
    if (longPress.shouldSuppressTap()) return;
    if (Date.now() < suppressClickUntilRef.current) return;
    if (isInteractiveOrSelectionTap(target)) return;
    if (!enableTapZones || !onTapZone || !isTouchOrMobileViewport()) return;

    const scroller = scrollerRef.current;
    if (!scroller) return;
    const zone = resolveScrollViewportTapZone(
      scroller.getBoundingClientRect(),
      getDocumentViewportHeight(),
      e.clientX,
      e.clientY,
      getTopChromeInset?.() ?? 0,
      getBottomChromeInset?.() ?? 0
    );
    if (zone) onTapZone(zone);
  };

  return {
    selectionActive: longPress.selectionActive,
    onTouchStart: handleTouchStart,
    onTouchMove: handleTouchMove,
    onTouchEnd: handleTouchEnd,
    onTouchCancel: longPress.handleTouchEnd,
    onClick: handleClick,
  };
}
