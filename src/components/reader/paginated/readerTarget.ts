import { measureAnchorRect, resolveAnchorInContainer } from '@/reader/anchor';
import {
  locateSheetFraction,
  sheetSourceSelector,
  toSheetAnchor,
  type DocxSheetFlow,
} from '@/reader/session/docxSheetFlow';
import type { ReadingAnchor } from '@/types/book';
import { COLUMN_GAP } from '../documentLayout/ColumnViewport';

export interface PaginatedTarget {
  kind: 'start' | 'end' | 'fraction' | 'anchor' | 'fragment';
  anchorId?: string;
  chapterIndex: number;
  fraction?: number;
  anchor?: ReadingAnchor;
  fromModeSwitch?: boolean;
  revision: number;
}

function fragmentElement(container: HTMLElement, target: PaginatedTarget, scope = '') {
  if (target.kind !== 'fragment' || !target.anchorId) return null;
  let id = target.anchorId;
  try {
    id = decodeURIComponent(id);
  } catch {
    // Some books use a literal percent sign in their IDs.
  }
  const fragment = `#${CSS.escape(id)}`;
  return container.querySelector<HTMLElement>(
    scope ? `${scope}${fragment}, ${scope} ${fragment}` : fragment
  );
}

function fragmentLocation(element: HTMLElement) {
  const blockEl =
    element.closest<HTMLElement>('[data-block]') ??
    element.querySelector<HTMLElement>('[data-block]');
  if (!blockEl) return null;
  if (!blockEl.contains(element) || blockEl === element) return { blockEl, charOffset: 0 };
  const prefix = document.createRange();
  prefix.selectNodeContents(blockEl);
  prefix.setEndBefore(element);
  return { blockEl, charOffset: prefix.toString().length };
}

function resolveReaderTarget(
  container: HTMLElement,
  target: PaginatedTarget,
  flow?: DocxSheetFlow
) {
  const index = target.chapterIndex;
  const scope = flow ? sheetSourceSelector(index) : undefined;
  if (target.kind === 'anchor' && target.anchor) {
    const anchor = flow ? toSheetAnchor(flow, index, target.anchor) : target.anchor;
    const location = resolveAnchorInContainer(container, anchor, scope);
    return { rect: measureAnchorRect(location), location };
  }
  const fragment = fragmentElement(container, target, scope);
  // For a section spanning columns, use its first box instead of the union.
  if (fragment) return { rect: fragment.getClientRects()[0], location: fragmentLocation(fragment) };
  if (!flow) return null;
  const fraction = target.kind === 'end' ? 1 : (target.fraction ?? 0);
  return locateSheetFraction(container, index, fraction);
}

export function measureReaderTarget(container: HTMLElement, target: PaginatedTarget) {
  return resolveReaderTarget(container, target)?.rect ?? null;
}

interface ColumnTarget {
  prose: HTMLElement | null;
  columns: HTMLElement | null;
  target: PaginatedTarget;
  layout: { pageWidth: number; pageHeight: number; scale: number };
  lastPage: number;
  chapterEnd: number;
  flow?: DocxSheetFlow;
}

// Coordinates relative to the columns box are independent of its transform.
export function resolveColumnTarget({
  prose,
  columns,
  target,
  layout: { pageWidth, pageHeight, scale },
  lastPage,
  chapterEnd,
  flow,
}: ColumnTarget) {
  const defaultPosition = { page: 0, offsetPx: 0, location: null };
  if (target.kind === 'end' && target.chapterIndex === chapterEnd - 1) {
    return { ...defaultPosition, page: lastPage };
  }
  if (!flow && target.kind === 'fraction') {
    const fraction = Math.max(0, Math.min(1, target.fraction ?? 0));
    return { ...defaultPosition, page: Math.round(fraction * lastPage) };
  }
  if (!prose || !columns) return defaultPosition;
  const resolved = resolveReaderTarget(prose, target, flow);
  if (!resolved?.rect) return defaultPosition;
  const { rect, location } = resolved;
  const columnsRect = columns.getBoundingClientRect();
  const page = Math.max(
    0,
    Math.floor(((rect.left - columnsRect.left) / scale + 2) / (pageWidth + COLUMN_GAP))
  );
  const offsetPx = Math.max(0, Math.min(pageHeight - 1, (rect.top - columnsRect.top) / scale));
  return { page: Math.min(lastPage, page), offsetPx, location };
}
