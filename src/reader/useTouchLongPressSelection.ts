import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

export const LONG_PRESS_DURATION_MS = 400;
const LONG_PRESS_MOVE_THRESHOLD_PX = 10;

const INTERACTIVE_TARGET_SELECTOR =
  'a[href], a[data-footnote], button, input, select, textarea, label, [role="button"], [role="link"]';

function isWordCharacter(ch: string): boolean {
  return /[\p{L}\p{N}_'-]/u.test(ch);
}

/**
 * Selects the word located under `(clientX, clientY)` inside `container` using
 * standard cross-browser caret hit-testing (`caretPositionFromPoint` / `caretRangeFromPoint`).
 */
export function selectWordAtPoint(
  clientX: number,
  clientY: number,
  container: HTMLElement
): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false;

  const point = textPointInContainer(clientX, clientY, container);
  if (!point) return false;
  const { node, offset } = point;
  const bounds = wordBounds(node.textContent ?? '', offset);
  if (!bounds) return false;

  const wordRange = document.createRange();
  wordRange.setStart(node, bounds.start);
  wordRange.setEnd(node, bounds.end);

  const selection = window.getSelection();
  if (!selection) return false;
  selection.removeAllRanges();
  selection.addRange(wordRange);
  return true;
}

function textPointInContainer(clientX: number, clientY: number, container: HTMLElement) {
  const doc = document as Document & {
    caretPositionFromPoint?: (
      px: number,
      py: number
    ) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (px: number, py: number) => Range | null;
  };

  let node: Node | null = null;
  let offset = 0;

  if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      node = pos.offsetNode;
      offset = pos.offset;
    }
  } else if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }
  if (!node || !container.contains(node)) return null;
  if (node.nodeType === Node.TEXT_NODE) return { node, offset };
  const child = node.childNodes[Math.min(offset, Math.max(0, node.childNodes.length - 1))];
  return child?.nodeType === Node.TEXT_NODE ? { node: child, offset: 0 } : null;
}

function wordBounds(text: string, offset: number) {
  if (!text.trim()) return null;

  const clamped = Math.max(0, Math.min(offset, text.length));
  let start = clamped;
  if (
    start > 0 &&
    (start === text.length || !isWordCharacter(text[start]!)) &&
    isWordCharacter(text[start - 1]!)
  ) {
    start -= 1;
  }
  if (!isWordCharacter(text[start] ?? '')) {
    return null;
  }

  let end = start + 1;
  while (start > 0 && isWordCharacter(text[start - 1]!)) start -= 1;
  while (end < text.length && isWordCharacter(text[end]!)) end += 1;
  return { start, end };
}

function hasActiveSelection(): boolean {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
}

function useSelectionDismissal(
  selectionActive: boolean,
  longPressJustSelectedAtRef: { current: number },
  deactivateSelection: () => void
) {
  useEffect(() => {
    if (!selectionActive) return;
    const handleSelectionChange = () => {
      if (Date.now() - longPressJustSelectedAtRef.current < 120) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.toString().trim().length === 0) {
        deactivateSelection();
      }
    };
    document.addEventListener('selectionchange', handleSelectionChange);
    return () => document.removeEventListener('selectionchange', handleSelectionChange);
  }, [selectionActive, deactivateSelection, longPressJustSelectedAtRef]);
}

interface TouchPoint {
  x: number;
  y: number;
  active: boolean;
}

function useLongPressCancellation(touchPointRef: { current: TouchPoint }, clearTimer: () => void) {
  const handleTouchMove = useCallback(
    (e: TouchEvent) => {
      if (!touchPointRef.current.active) return;
      if (e.touches.length !== 1) {
        touchPointRef.current.active = false;
        clearTimer();
        return;
      }
      const t0 = e.touches[0]!;
      if (
        Math.hypot(t0.clientX - touchPointRef.current.x, t0.clientY - touchPointRef.current.y) >
        LONG_PRESS_MOVE_THRESHOLD_PX
      ) {
        touchPointRef.current.active = false;
        clearTimer();
      }
    },
    [clearTimer, touchPointRef]
  );

  const handleTouchEnd = useCallback(() => {
    touchPointRef.current.active = false;
    clearTimer();
  }, [clearTimer, touchPointRef]);
  return { handleTouchMove, handleTouchEnd };
}

/**
 * Prevents accidental tap/double-tap text selection on touch viewports while unlocking
 * `user-select: text` and selecting the word under the finger after a stationary long-press (~400ms).
 */
export function useTouchLongPressSelection(
  containerRef: { current: HTMLElement | null },
  enabled = true
) {
  const [selectionActive, setSelectionActive] = useState(false);
  const timerRef = useRef<number | null>(null);
  const touchPointRef = useRef<TouchPoint>({
    x: 0,
    y: 0,
    active: false,
  });
  const suppressTapUntilRef = useRef(0);
  const longPressJustSelectedAtRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const deactivateSelection = useCallback(() => {
    setSelectionActive(false);
    containerRef.current?.classList.remove('touch-selection-active');
  }, [containerRef]);

  useSelectionDismissal(selectionActive, longPressJustSelectedAtRef, deactivateSelection);

  useEffect(() => clearTimer, [clearTimer]);

  const handleTouchStart = useCallback(
    (e: TouchEvent) => {
      clearTimer();
      if (!enabled || e.touches.length !== 1) {
        touchPointRef.current.active = false;
        return;
      }
      const container = containerRef.current;
      const target = e.target as HTMLElement | null;
      if (!container || target?.closest(INTERACTIVE_TARGET_SELECTOR)) {
        touchPointRef.current.active = false;
        return;
      }

      if (hasActiveSelection()) {
        // Keep tap click suppressed briefly so tapping to dismiss selection does not turn a page.
        suppressTapUntilRef.current = Date.now() + 450;
        touchPointRef.current.active = false;
        return;
      }
      if (selectionActive) {
        deactivateSelection();
      }

      const t0 = e.touches[0]!;
      touchPointRef.current = { x: t0.clientX, y: t0.clientY, active: true };
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (!touchPointRef.current.active) return;
        const targetEl = containerRef.current;
        if (!targetEl || targetEl.closest('[inert]')) return;

        longPressJustSelectedAtRef.current = Date.now();
        suppressTapUntilRef.current = Date.now() + 500;
        targetEl.classList.add('touch-selection-active');
        setSelectionActive(true);
        selectWordAtPoint(touchPointRef.current.x, touchPointRef.current.y, targetEl);
      }, LONG_PRESS_DURATION_MS);
    },
    [enabled, containerRef, selectionActive, clearTimer, deactivateSelection]
  );

  const { handleTouchMove, handleTouchEnd } = useLongPressCancellation(touchPointRef, clearTimer);

  const shouldSuppressTap = useCallback((): boolean => {
    return Date.now() < suppressTapUntilRef.current;
  }, []);

  return {
    selectionActive,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
    shouldSuppressTap,
  };
}
