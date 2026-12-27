import { useLayoutEffect, useState } from 'preact/hooks';
import { clampColumnWidthPx } from '@/reader/scrollChrome';
import { isTouchOrMobileViewport } from '@/reader/tapZones';
import type { DesktopMaxWidthMode } from '@/types/reader';

const DESKTOP_EXIT_GUTTER_MIN_PX = 190;

export function resolveDesktopExitFullscreenCompact(params: {
  isMobileViewport: boolean;
  windowWidth: number;
  columnRight: number | null;
  desktopMaxWidthMode: DesktopMaxWidthMode;
  desktopMaxWidthPx: number;
}): boolean {
  if (params.isMobileViewport) return false;
  const safeWindowWidth = Math.max(0, params.windowWidth);
  const hasMeasuredRect =
    params.columnRight !== null && Number.isFinite(params.columnRight) && params.columnRight > 0;
  const effectiveColWidth =
    params.desktopMaxWidthMode === 'auto'
      ? safeWindowWidth
      : Math.min(
          clampColumnWidthPx(params.desktopMaxWidthPx, safeWindowWidth),
          Math.max(0, safeWindowWidth - 24)
        );
  const effectiveColumnRight = hasMeasuredRect
    ? params.columnRight!
    : Math.min(safeWindowWidth, safeWindowWidth / 2 + effectiveColWidth / 2);
  const rightGutter = Math.max(0, safeWindowWidth - effectiveColumnRight);
  return rightGutter < DESKTOP_EXIT_GUTTER_MIN_PX;
}

export function useDesktopExitGutter(
  articleFrameRef: { current: HTMLDivElement | null },
  {
    desktopMaxWidthMode,
    desktopMaxWidthPx,
  }: {
    desktopMaxWidthMode: DesktopMaxWidthMode;
    desktopMaxWidthPx: number;
  },
  layoutKey: string
) {
  const [isMobileViewport, setIsMobileViewport] = useState(isTouchOrMobileViewport);
  const [desktopExitCompact, setDesktopExitCompact] = useState(false);

  useLayoutEffect(() => {
    const measureExitGutter = () => {
      const mobile = isTouchOrMobileViewport();
      setIsMobileViewport(mobile);
      const colRight = articleFrameRef.current?.getBoundingClientRect().right ?? null;
      setDesktopExitCompact(
        resolveDesktopExitFullscreenCompact({
          isMobileViewport: mobile,
          windowWidth: window.innerWidth,
          columnRight: colRight,
          desktopMaxWidthMode,
          desktopMaxWidthPx,
        })
      );
    };

    measureExitGutter();
    window.addEventListener('resize', measureExitGutter);
    const frame = articleFrameRef.current;
    const observer =
      typeof ResizeObserver !== 'undefined' && frame ? new ResizeObserver(measureExitGutter) : null;
    if (frame) observer?.observe(frame);
    return () => {
      window.removeEventListener('resize', measureExitGutter);
      observer?.disconnect();
    };
  }, [articleFrameRef, desktopMaxWidthMode, desktopMaxWidthPx, layoutKey]);

  return { isMobileViewport, desktopExitCompact };
}
