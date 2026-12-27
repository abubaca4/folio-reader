import { measureAnchorRect, resolveAnchorInContainer } from '@/reader/anchor';
import type { ReadingAnchor } from '@/types/book';

export function getPannedSheetStage(
  stage: HTMLElement | null,
  aligned: { left: number; top: number } | null
) {
  if (!stage || !aligned) return null;
  const panned =
    Math.abs(stage.scrollTop - aligned.top) > 1 || Math.abs(stage.scrollLeft - aligned.left) > 1;
  return panned ? stage : null;
}

export function alignSheetStage(
  stage: HTMLElement,
  prose: HTMLElement,
  anchor: ReadingAnchor | null
) {
  const rect = anchor && measureAnchorRect(resolveAnchorInContainer(prose, anchor));
  if (!rect) {
    stage.scrollTop = 0;
    stage.scrollLeft = 0;
  } else {
    const bounds = stage.getBoundingClientRect();
    const inset = 8;
    if (rect.top < bounds.top + inset || rect.bottom > bounds.bottom - inset) {
      stage.scrollTop += rect.top - bounds.top - inset;
    }
    if (rect.left < bounds.left + inset || rect.right > bounds.left + stage.clientWidth - inset) {
      stage.scrollLeft += rect.left - bounds.left - inset;
    }
  }
  return { left: stage.scrollLeft, top: stage.scrollTop };
}

export function visibleSheetRect(rect: DOMRect, stage: HTMLElement): DOMRect {
  const stageRect = stage.getBoundingClientRect();
  const left = Math.max(rect.left, stageRect.left);
  const top = Math.max(rect.top, stageRect.top);
  const right = Math.min(rect.right, stageRect.right);
  const bottom = Math.min(rect.bottom, stageRect.bottom);
  if (right <= left || bottom <= top) return rect;
  return new DOMRect(left, top, right - left, bottom - top);
}
