import type { BookMetadata, ChapterRecord, ReadingAnchor } from '@/types/book';

export interface AnchorResolutionResult {
  blockEl: HTMLElement | null;
  range: Range | null;
  blockIndex: number;
  charOffset: number;
  matchQuality: 'exact' | 'fuzzy' | 'block-fallback' | 'chapter-start';
}

function measureCharacterRect(node: Text, offset: number): DOMRect | null {
  const probe = node.ownerDocument.createRange();
  probe.setStart(node, offset);
  probe.setEnd(node, offset + 1);
  const rect = probe.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0 ? rect : null;
}

function hasArea(rect: DOMRect | undefined): rect is DOMRect {
  return !!rect && (rect.width > 0 || rect.height > 0);
}

function measureFollowingCharacter(range: Range, start: Text, blockEl: HTMLElement | null) {
  // A collapsed caret at a wrap or inline boundary can be on the preceding line.
  let node: Text | null = start;
  let offset = range.startOffset;
  if (offset === start.length && blockEl) {
    const walker = blockEl.ownerDocument.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
    walker.currentNode = start;
    do {
      node = walker.nextNode() as Text | null;
    } while (node && !node.length);
    offset = 0;
  }
  return node && offset < node.length ? measureCharacterRect(node, offset) : null;
}

export function measureAnchorRect({ range, blockEl }: AnchorResolutionResult): DOMRect | null {
  const start = range?.startContainer;
  if (range && start instanceof Text) {
    const following = measureFollowingCharacter(range, start, blockEl);
    if (following) return following;
  }
  const caret = range?.getBoundingClientRect();
  if (hasArea(caret)) return caret;
  if (start instanceof Text && start.length && range?.startOffset === start.length) {
    const rect = measureCharacterRect(start, start.length - 1);
    if (rect) return rect;
  }
  const block = blockEl?.getBoundingClientRect();
  return hasArea(block) ? block : null;
}

export function resolveChapterIndexForAnchor(
  book: BookMetadata,
  anchor: Pick<ReadingAnchor, 'chapterId' | 'chapterIndex'>
): number {
  const count = Math.max(1, book.chapterCount);
  const ids = book.chapterIds ?? book.spineHrefs;
  if (ids && anchor.chapterId) {
    const exactIdx = ids.indexOf(anchor.chapterId);
    if (exactIdx >= 0 && exactIdx < count) {
      return exactIdx;
    }
    const lowerTarget = anchor.chapterId.toLowerCase();
    const ciIdx = ids.findIndex((id) => id.toLowerCase() === lowerTarget);
    if (ciIdx >= 0 && ciIdx < count) {
      return ciIdx;
    }
  }
  return Math.max(0, Math.min(count - 1, Math.round(anchor.chapterIndex)));
}

export function createRangeAtCharOffset(element: Element, charOffset: number): Range | null {
  if (typeof document === 'undefined') return null;
  const doc = element.ownerDocument;
  const walker = doc.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let remaining = Math.max(0, charOffset);
  let lastTextNode: Text | null = null;
  let node = walker.nextNode() as Text | null;

  while (node) {
    lastTextNode = node;
    const len = node.nodeValue?.length ?? 0;
    if (remaining <= len) {
      const range = doc.createRange();
      range.setStart(node, remaining);
      range.setEnd(node, remaining);
      return range;
    }
    remaining -= len;
    node = walker.nextNode() as Text | null;
  }

  const range = doc.createRange();
  if (lastTextNode) {
    const len = lastTextNode.nodeValue?.length ?? 0;
    range.setStart(lastTextNode, len);
    range.setEnd(lastTextNode, len);
  } else {
    range.selectNodeContents(element);
    range.collapse(true);
  }
  return range;
}

function getCharOffsetWithinBlock(
  blockEl: Element,
  targetNode: Node,
  targetOffset: number
): number {
  if (!blockEl.contains(targetNode)) return 0;
  const doc = blockEl.ownerDocument;
  const walker = doc.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
  let total = 0;
  let current = walker.nextNode();
  while (current) {
    if (current === targetNode) {
      return total + Math.max(0, Math.min(targetNode.nodeValue?.length ?? 0, targetOffset));
    }
    total += current.nodeValue?.length ?? 0;
    current = walker.nextNode();
  }
  return total;
}

function caretOffsetFromPoint(
  doc: Document,
  x: number,
  y: number
): { node: Node; offset: number } | null {
  const docWithFirefoxCaret = doc as Document & {
    caretPositionFromPoint?: (
      px: number,
      py: number
    ) => { offsetNode: Node; offset: number } | null;
  };
  if (typeof docWithFirefoxCaret.caretPositionFromPoint === 'function') {
    const pos = docWithFirefoxCaret.caretPositionFromPoint(x, y);
    if (pos?.offsetNode) {
      return { node: pos.offsetNode, offset: pos.offset };
    }
  }
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(x, y);
    if (range?.startContainer) {
      return { node: range.startContainer, offset: range.startOffset };
    }
  }
  return null;
}

export function buildAnchorFromBlock(
  chapter: Pick<ChapterRecord, 'chapterId' | 'chapterIndex'>,
  blockEl: Element,
  charOffset: number,
  globalPercent: number
): ReadingAnchor {
  const text = blockEl.textContent ?? '';
  const clampedOffset = Math.max(0, Math.min(text.length, Math.round(charOffset)));
  const blockIdxAttr = blockEl.getAttribute('data-block');
  const parsedIdx = blockIdxAttr !== null ? Number.parseInt(blockIdxAttr, 10) : 0;

  return {
    chapterId: chapter.chapterId,
    chapterIndex: chapter.chapterIndex,
    blockIndex: Number.isFinite(parsedIdx) ? Math.max(0, parsedIdx) : 0,
    charOffset: clampedOffset,
    contextBefore: text.slice(Math.max(0, clampedOffset - 20), clampedOffset),
    contextAfter: text.slice(clampedOffset, Math.min(text.length, clampedOffset + 20)),
    globalPercent: Math.max(0, Math.min(100, Math.round(globalPercent * 100) / 100)),
    updatedAt: Date.now(),
  };
}

export function capturePaginatedAnchor(
  container: HTMLElement,
  viewportRect: DOMRect,
  chapter: Pick<ChapterRecord, 'chapterId' | 'chapterIndex'>,
  globalPercent: number
): ReadingAnchor {
  const hit = probePaginatedCaret(container, viewportRect);
  if (hit) return buildAnchorFromBlock(chapter, hit.block, hit.offset, globalPercent);

  const blocks = container.querySelectorAll<HTMLElement>('[data-block]');
  const bestBlock = firstPaginatedBlock(blocks, viewportRect);
  if (bestBlock) {
    return buildAnchorFromBlock(chapter, bestBlock, 0, globalPercent);
  }
  const adjacent = adjacentDocxGapBlock(container, viewportRect, blocks);
  if (adjacent)
    return buildAnchorFromBlock(chapter, adjacent.block, adjacent.offset, globalPercent);

  return buildChapterStartAnchor(chapter, globalPercent);
}

function buildChapterStartAnchor(
  chapter: Pick<ChapterRecord, 'chapterId' | 'chapterIndex'>,
  globalPercent: number
): ReadingAnchor {
  return {
    chapterId: chapter.chapterId,
    chapterIndex: chapter.chapterIndex,
    blockIndex: 0,
    charOffset: 0,
    contextBefore: '',
    contextAfter: '',
    globalPercent: Math.max(0, Math.min(100, Math.round(globalPercent * 100) / 100)),
    updatedAt: Date.now(),
  };
}

function blockContainingCaret(container: HTMLElement, node: Node): Element | null {
  if (!container.contains(node)) return null;
  const parent = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const block = parent?.closest('[data-block]');
  return block && container.contains(block) ? block : null;
}

function probePaginatedCaret(container: HTMLElement, viewportRect: DOMRect) {
  const doc = container.ownerDocument;
  // Probe top-left lines of current visible page with caret APIs for sub-paragraph accuracy.
  // Probe two X offsets so first-line text-indent whitespace doesn't miss the top line.
  const probeXs = [
    viewportRect.left + Math.min(48, Math.max(12, viewportRect.width * 0.15)),
    viewportRect.left + Math.min(112, Math.max(24, viewportRect.width * 0.35)),
  ];
  for (let dy = 12; dy <= Math.min(96, viewportRect.height - 8); dy += 18) {
    const probeY = viewportRect.top + dy;
    for (const probeX of probeXs) {
      const caret = caretOffsetFromPoint(doc, probeX, probeY);
      if (!caret) continue;
      const block = blockContainingCaret(container, caret.node);
      if (block)
        return { block, offset: getCharOffsetWithinBlock(block, caret.node, caret.offset) };
    }
  }
  return null;
}

function firstPaginatedBlock(blocks: NodeListOf<HTMLElement>, viewportRect: DOMRect) {
  // Fallback: top-most [data-block] fragment overlapping viewport bounds.
  let bestBlock: HTMLElement | null = null;
  let bestTop = Number.POSITIVE_INFINITY;
  for (const block of blocks) {
    const clientRects =
      typeof block.getClientRects === 'function' ? Array.from(block.getClientRects()) : [];
    const rects = clientRects.length > 0 ? clientRects : [block.getBoundingClientRect()];
    for (const rect of rects) {
      if (rect.width === 0 && rect.height === 0) continue;
      if (overlapsPaginatedViewport(rect, viewportRect)) {
        if (rect.top < bestTop) {
          bestTop = rect.top;
          bestBlock = block;
        }
      }
    }
  }
  return bestBlock;
}

function overlapsPaginatedViewport(rect: DOMRect, viewport: DOMRect): boolean {
  return (
    rect.right > viewport.left + 4 &&
    rect.left < viewport.right - 4 &&
    rect.bottom > viewport.top + 2 &&
    rect.top < viewport.bottom - 2
  );
}

function adjacentDocxGapBlock(
  container: HTMLElement,
  viewport: DOMRect,
  blocks: NodeListOf<HTMLElement>
) {
  const gap = Array.from(container.querySelectorAll(':scope > [data-docx-gap-block]')).find((el) =>
    Array.from(el.getClientRects()).some((rect) => overlapsPaginatedViewport(rect, viewport))
  );
  if (!gap) return null;
  let previous: HTMLElement | undefined;
  for (const block of blocks) {
    if (block.hasAttribute('data-docx-sheet-empty')) continue;
    if (gap.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING)
      return { block, offset: 0 };
    previous = block;
  }
  return previous ? { block: previous, offset: previous.textContent?.length ?? 0 } : null;
}

// A drawer or another overlay intercepts caret hit testing. Resolve the first
// visible line from text geometry instead of estimating a fraction of a word.
function firstVisibleTextOffset(block: HTMLElement, top: number): number {
  const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const range = block.ownerDocument.createRange();
  let base = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    let lo = 0;
    let hi = node.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      range.setStart(node, mid);
      range.setEnd(node, mid + 1);
      if (range.getBoundingClientRect().bottom <= top + 4) lo = mid + 1;
      else hi = mid;
    }
    while (lo < node.length && /\s/.test(node.data[lo]!)) lo++;
    if (lo < node.length) return base + lo;
    base += node.length;
  }
  return 0;
}

export function captureVerticalAnchor(
  container: HTMLElement,
  topBoundaryY: number,
  chapter: Pick<ChapterRecord, 'chapterId' | 'chapterIndex'>,
  globalPercent: number
): ReadingAnchor {
  const hit = probeVerticalCaret(container, topBoundaryY);
  if (hit) return buildAnchorFromBlock(chapter, hit.block, hit.offset, globalPercent);

  const blocks = container.querySelectorAll<HTMLElement>('[data-block]');
  for (const block of blocks) {
    const rect = block.getBoundingClientRect();
    if (rect.height === 0 && block.tagName !== 'HR') continue;
    if (rect.bottom > topBoundaryY + 4) {
      const offset = rect.top < topBoundaryY ? firstVisibleTextOffset(block, topBoundaryY) : 0;
      return buildAnchorFromBlock(chapter, block, offset, globalPercent);
    }
  }

  return buildChapterStartAnchor(chapter, globalPercent);
}

function probeVerticalCaret(container: HTMLElement, topBoundaryY: number) {
  const doc = container.ownerDocument;
  const containerRect = container.getBoundingClientRect();
  const probeXs = [
    // Paginated reflow starts at this exact offset. Prefer the line edge
    // so switching from a scroll view cannot cut off its first word.
    containerRect.left + 0.5,
    containerRect.left + Math.min(48, Math.max(12, containerRect.width * 0.2)),
    containerRect.left + Math.min(112, Math.max(24, containerRect.width * 0.4)),
  ];
  for (const dy of [8, 18, 30, 44]) {
    for (const probeX of probeXs) {
      const caret = caretOffsetFromPoint(doc, probeX, topBoundaryY + dy);
      if (caret?.node.nodeType !== Node.TEXT_NODE) continue;
      const block = blockContainingCaret(container, caret.node);
      if (!block) continue;
      const rect = block.getBoundingClientRect();
      if (!(rect.bottom > topBoundaryY + 2 || (rect.width === 0 && rect.height === 0))) continue;
      const offset = getCharOffsetWithinBlock(block, caret.node, caret.offset);
      return {
        block,
        offset: probeX === probeXs[0] ? offset : rewindToWordStart(block.textContent ?? '', offset),
      };
    }
  }
  return null;
}

function rewindToWordStart(text: string, offset: number): number {
  // An inset probe can land inside a word. Bound the rewind for
  // unspaced scripts and very large text nodes.
  const word = text.slice(Math.max(0, offset - 48), offset).match(/(?:^|\s)(\S+)$/)?.[1];
  return word && word.length < 48 ? offset - word.length : offset;
}

function normalizeWs(str: string): string {
  return str.replace(/\s+/g, ' ');
}

export function verifyContextAtOffset(
  text: string,
  offset: number,
  anchor: ReadingAnchor
): boolean {
  const beforeLen = anchor.contextBefore.length;
  const afterLen = anchor.contextAfter.length;
  if (beforeLen === 0 && afterLen === 0) {
    return offset <= text.length;
  }

  const actualBefore = text.slice(Math.max(0, offset - beforeLen), offset);
  const actualAfter = text.slice(offset, Math.min(text.length, offset + afterLen));

  const beforeOk =
    beforeLen === 0 || normalizeWs(actualBefore) === normalizeWs(anchor.contextBefore);
  const afterOk = afterLen === 0 || normalizeWs(actualAfter) === normalizeWs(anchor.contextAfter);

  return beforeOk && afterOk;
}

function resolveExactAnchor(targetBlock: HTMLElement | null, anchor: ReadingAnchor) {
  if (!targetBlock) return null;
  const text = targetBlock.textContent ?? '';
  const charOffset = Math.max(0, Math.min(text.length, anchor.charOffset));
  if (!verifyContextAtOffset(text, charOffset, anchor)) return null;
  return {
    blockEl: targetBlock,
    range: createRangeAtCharOffset(targetBlock, charOffset),
    blockIndex: anchor.blockIndex,
    charOffset,
    matchQuality: 'exact' as const,
  };
}

/**
 * Resolves a ReadingAnchor within a rendered chapter DOM container:
 * 1. Exact blockIndex + charOffset + verified surrounding context.
 * 2. Local fuzzy search across chapter blocks for contextBefore + contextAfter.
 * 3. Block index fallback or chapter start.
 */
export function resolveAnchorInContainer(
  container: HTMLElement,
  anchor: ReadingAnchor,
  scope = '[data-block]'
): AnchorResolutionResult {
  const targetBlock = container.querySelector<HTMLElement>(
    `${scope}[data-block="${anchor.blockIndex}"]`
  );
  const exact = resolveExactAnchor(targetBlock, anchor);
  if (exact) return exact;

  const blocks = container.querySelectorAll<HTMLElement>(scope);
  const fuzzy = resolveFuzzyAnchor(blocks, anchor);
  if (fuzzy) return fuzzy;

  if (targetBlock) {
    const text = targetBlock.textContent ?? '';
    const clamped = Math.max(0, Math.min(text.length, anchor.charOffset));
    return {
      blockEl: targetBlock,
      range: createRangeAtCharOffset(targetBlock, clamped),
      blockIndex: anchor.blockIndex,
      charOffset: clamped,
      matchQuality: 'block-fallback',
    };
  }

  return {
    blockEl: blocks[0] ?? null,
    range: blocks[0] ? createRangeAtCharOffset(blocks[0], 0) : null,
    blockIndex: 0,
    charOffset: 0,
    matchQuality: 'chapter-start',
  };
}

function resolveFuzzyAnchor(
  blocks: NodeListOf<HTMLElement>,
  anchor: ReadingAnchor
): AnchorResolutionResult | null {
  const combinedNeedle = `${anchor.contextBefore}${anchor.contextAfter}`;
  if (combinedNeedle.length < 4) return null;
  for (const block of blocks) {
    const index = (block.textContent ?? '').indexOf(combinedNeedle);
    if (index >= 0) return fuzzyAnchorResult(block, index + anchor.contextBefore.length);
  }

  // Match contextAfter or contextBefore independently with best snippet overlap.
  const candidates: Array<{ block: HTMLElement; offset: number; score: number }> = [];
  const probeAfter = anchor.contextAfter.trim();
  const probeBefore = anchor.contextBefore.trim();
  for (const block of blocks) {
    const text = block.textContent ?? '';
    if (!text) continue;
    if (probeAfter.length >= 4) {
      for (
        let offset = text.indexOf(probeAfter);
        offset >= 0;
        offset = text.indexOf(probeAfter, offset + 1)
      ) {
        const overlap =
          probeBefore.length > 0 ? precedingOverlap(text, offset, anchor.contextBefore) : 0;
        candidates.push({ block, offset, score: probeAfter.length * 2 + overlap });
      }
    }
    if (probeBefore.length >= 4 && candidates.length === 0) {
      const index = text.indexOf(probeBefore);
      if (index >= 0) {
        candidates.push({ block, offset: index + probeBefore.length, score: probeBefore.length });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  return best ? fuzzyAnchorResult(best.block, best.offset) : null;
}

function precedingOverlap(text: string, offset: number, before: string): number {
  const actual = text.slice(Math.max(0, offset - before.length), offset);
  let length = 0;
  while (
    length < actual.length &&
    actual[actual.length - 1 - length] === before[before.length - 1 - length]
  ) {
    length++;
  }
  return length;
}

function fuzzyAnchorResult(block: HTMLElement, offset: number): AnchorResolutionResult {
  return {
    blockEl: block,
    range: createRangeAtCharOffset(block, offset),
    blockIndex: Number.parseInt(block.getAttribute('data-block') ?? '0', 10) || 0,
    charOffset: offset,
    matchQuality: 'fuzzy',
  };
}
