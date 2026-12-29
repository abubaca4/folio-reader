import { useLayoutEffect, useRef } from 'preact/hooks';
import { isTauri } from '@/platform/env';
import {
  handleFootnoteClick,
  isInteractiveOrSelectionTap,
  isTouchOrMobileViewport,
  resolveTapZoneFromPoint,
} from '@/reader/tapZones';
import { useTouchLongPressSelection } from '@/reader/useTouchLongPressSelection';
import type { PaginatedViewProps } from '../PaginatedView';

export function usePaginatedInputState(
  stageRef: { current: HTMLDivElement | null },
  fontSize: number
) {
  const lastWheelTurnAtRef = useRef(0);
  const touchStateRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    pinchDist: number | null;
    pinchFont: number;
    dragY: number | null;
  }>({
    startX: 0,
    startY: 0,
    startTime: 0,
    pinchDist: null,
    pinchFont: fontSize,
    dragY: null,
  });
  const justSwipedRef = useRef(false);
  const longPress = useTouchLongPressSelection(stageRef);
  return { lastWheelTurnAtRef, touchStateRef, justSwipedRef, longPress };
}

type InputState = ReturnType<typeof usePaginatedInputState>;
type TurnPage = (direction: 'prev' | 'next') => void;
type StepLine = (steps: number) => void;

export function usePaginatedMarginWheel(
  readerShellRef: PaginatedViewProps['readerShellRef'],
  onWheel: ((event: WheelEvent) => void) | undefined
) {
  useLayoutEffect(() => {
    const shell = readerShellRef?.current;
    if (!shell || !onWheel) return;

    const wheel = (event: WheelEvent) => {
      if (event.target === shell) onWheel(event);
    };
    shell.addEventListener('wheel', wheel, { passive: false });
    return () => shell.removeEventListener('wheel', wheel);
  }, [readerShellRef, onWheel]);
}

export function paginatedPointerHandlers(
  { sheet = false, enableTapZones, onOpenFootnote, onTapZone }: PaginatedViewProps,
  { stageRef, canPanSheet }: { stageRef: { current: HTMLDivElement | null }; canPanSheet: boolean },
  { justSwipedRef, longPress, lastWheelTurnAtRef }: InputState,
  turnPage: TurnPage,
  stepLine: StepLine
) {
  const handleStageMouseDown = (e: MouseEvent) => {
    if (e.button !== 0 || isTouchOrMobileViewport() || e.detail < 2) return;
    const target = e.target as HTMLElement | null;
    if (
      target?.closest(
        'a[href], a[data-footnote], button, input, select, textarea, label, [role="button"], [role="link"]'
      )
    ) {
      return;
    }
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const relX = e.clientX - rect.left;
    // Prevent double/triple-click word selection in desktop left/right 30% page-turn zones.
    if (rect.width > 0 && (relX < rect.width * 0.3 || relX > rect.width * 0.7)) {
      e.preventDefault();
    }
  };

  const handleStageClick = (e: MouseEvent) => {
    if (justSwipedRef.current) {
      justSwipedRef.current = false;
      return;
    }
    if (longPress.shouldSuppressTap()) {
      return;
    }
    if (e.button !== 0) return;

    const target = e.target as HTMLElement | null;
    // Priority 1: Footnote link
    if (handleFootnoteClick(e, target, onOpenFootnote)) return;

    // Priority 2: Links, interactive UI controls, and active text selection
    if (isInteractiveOrSelectionTap(target)) {
      return;
    }

    const stage = stageRef.current;
    if (stage)
      handlePageAreaClick(e, stage.getBoundingClientRect(), enableTapZones, turnPage, onTapZone);
  };

  const handleWheel = (e: WheelEvent) => {
    if (e.ctrlKey || e.metaKey) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) * 1.5) return;

    let delta = e.deltaY;
    if (e.deltaMode === 1) delta *= 16;
    else if (e.deltaMode === 2) delta *= 400;

    if (!Number.isFinite(delta) || Math.abs(delta) < 18) {
      return;
    }

    e.preventDefault();
    const now = Date.now();
    // Alt+wheel scrolls by whole lines instead of turning pages.
    if (e.altKey && !sheet) {
      if (now - lastWheelTurnAtRef.current < 120) return;
      lastWheelTurnAtRef.current = now;
      stepLine(delta > 0 ? 1 : -1);
      return;
    }
    if (now - lastWheelTurnAtRef.current < 280) {
      return;
    }
    lastWheelTurnAtRef.current = now;
    turnPage(delta > 0 ? 'next' : 'prev');
  };
  return {
    onMouseDown: handleStageMouseDown,
    onClick: handleStageClick,
    onWheel: canPanSheet ? undefined : handleWheel,
  };
}

function handlePageAreaClick(
  e: MouseEvent,
  rect: DOMRect,
  enableTapZones: boolean,
  turnPage: TurnPage,
  onTapZone: PaginatedViewProps['onTapZone']
) {
  const relX = e.clientX - rect.left;
  const relY = e.clientY - rect.top;
  if (relX < 0 || relY < 0 || relX > rect.width || relY > rect.height) return;

  if (!isTouchOrMobileViewport()) {
    // Desktop Paginated mode: left 30% = prev page, right 30% = next page.
    if (relX < rect.width * 0.3) {
      turnPage('prev');
    } else if (relX > rect.width * 0.7) {
      turnPage('next');
    }
    return;
  }

  // Priority 4: Invisible 9-zone tap grid (mobile / touch viewports)
  if (!enableTapZones) return;
  const zone = resolveTapZoneFromPoint(rect, e.clientX, e.clientY);
  if (zone) onTapZone(zone);
}

export function paginatedTouchHandlers(
  props: PaginatedViewProps,
  { canPanSheet, lineHeightRef }: { canPanSheet: boolean; lineHeightRef: { current: number } },
  { justSwipedRef, touchStateRef, longPress }: InputState,
  turnPage: TurnPage,
  stepLine: StepLine,
  measureLineHeightPx: () => number | null
) {
  const { enableSwipe, enablePinchZoom, fontSize } = props;

  const handleTouchStart = (e: TouchEvent) => {
    longPress.handleTouchStart(e);
    const pinchActive = enablePinchZoom && isTauri();
    if (e.touches.length === 2 && pinchActive) {
      const t0 = e.touches[0]!;
      const t1 = e.touches[1]!;
      touchStateRef.current.pinchDist = Math.hypot(
        t1.clientX - t0.clientX,
        t1.clientY - t0.clientY
      );
      touchStateRef.current.pinchFont = fontSize;
      return;
    }
    if (e.touches.length === 1) {
      const t0 = e.touches[0]!;
      touchStateRef.current.startX = t0.clientX;
      touchStateRef.current.startY = t0.clientY;
      touchStateRef.current.startTime = Date.now();
      touchStateRef.current.pinchDist = null;
      touchStateRef.current.dragY = t0.clientY;
    }
  };

  const handleTouchEnd = (e: TouchEvent) => {
    longPress.handleTouchEnd();
    if (longPress.shouldSuppressTap()) {
      touchStateRef.current.pinchDist = null;
      return;
    }
    if (touchStateRef.current.pinchDist !== null) {
      touchStateRef.current.pinchDist = null;
      return;
    }
    if (!enableSwipe || canPanSheet || e.changedTouches.length !== 1) return;
    const t0 = e.changedTouches[0]!;
    const dx = t0.clientX - touchStateRef.current.startX;
    const dy = t0.clientY - touchStateRef.current.startY;
    const dt = Date.now() - touchStateRef.current.startTime;

    if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.35 && dt < 650) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        return;
      }
      justSwipedRef.current = true;
      window.setTimeout(() => {
        justSwipedRef.current = false;
      }, 300);
      turnPage(dx < 0 ? 'next' : 'prev');
    }
  };
  return {
    onTouchStart: handleTouchStart,
    onTouchMove: (event: TouchEvent) => {
      longPress.handleTouchMove(event);
      movePaginatedTouch(
        event,
        props,
        { justSwipedRef, touchStateRef },
        stepLine,
        measureLineHeightPx,
        lineHeightRef
      );
    },
    onTouchEnd: handleTouchEnd,
    onTouchCancel: longPress.handleTouchEnd,
  };
}

function movePaginatedTouch(
  e: TouchEvent,
  { sheet = false, enablePinchZoom, fontSize, onFontSizeChange }: PaginatedViewProps,
  { justSwipedRef, touchStateRef }: Pick<InputState, 'justSwipedRef' | 'touchStateRef'>,
  stepLine: StepLine,
  measureLineHeightPx: () => number | null,
  lineHeightRef: { current: number }
) {
  if (sheet) return;
  // Vertical drag scrolls by whole lines (consumed in lineHeight steps
  // from the drag anchor); horizontal swipes still turn pages on end.
  if (
    e.touches.length === 1 &&
    touchStateRef.current.pinchDist === null &&
    touchStateRef.current.dragY !== null
  ) {
    const t0 = e.touches[0]!;
    const dx = t0.clientX - touchStateRef.current.startX;
    const anchorY = touchStateRef.current.dragY;
    const dy = anchorY - t0.clientY;
    if (Math.abs(dy) > Math.abs(dx) * 1.2) {
      const lh = measureLineHeightPx() ?? lineHeightRef.current;
      const steps = Math.trunc(dy / lh);
      if (steps !== 0) {
        stepLine(steps);
        touchStateRef.current.dragY = anchorY - steps * lh;
        justSwipedRef.current = true;
        window.setTimeout(() => {
          justSwipedRef.current = false;
        }, 300);
      }
    }
  }
  if (e.touches.length === 2 && enablePinchZoom && isTauri() && touchStateRef.current.pinchDist) {
    const t0 = e.touches[0]!;
    const t1 = e.touches[1]!;
    const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
    const ratio = dist / touchStateRef.current.pinchDist;
    if (Math.abs(ratio - 1) > 0.08) {
      const next = Math.round(touchStateRef.current.pinchFont * ratio);
      if (next !== fontSize) {
        onFontSizeChange(next);
      }
    }
  }
}
