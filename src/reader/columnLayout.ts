import { buildAnchorFromBlock, measureAnchorRect, resolveAnchorInContainer, type AnchorResolutionResult } from './anchor';
import type { ReadingAnchor } from '@/types/book';

// Keep the original text nodes in document order. Hidden text still contributes to
// block.textContent, so bookmarks, search and selection offsets stay chapter-relative.
// Only change the prefix on a reflow or a line step, never on ordinary turns.
export function startColumnsAt(prose: HTMLElement, block: HTMLElement, offset: number): () => void {
  const undo: Array<() => void> = [];
  const hide = (node: Node) => {
    if (node instanceof HTMLElement) {
      if (node.hidden) return;
      node.hidden = true;
      undo.push(() => { node.hidden = false; });
    } else if (node instanceof Text && node.length) {
      const span = document.createElement('span');
      span.hidden = true;
      node.replaceWith(span);
      span.append(node);
      undo.push(() => span.replaceWith(node));
    }
  };

  let start: Node = block;
  if (offset > 0) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let remaining = offset;
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      if (remaining < n.length) {
        start = n;
        if (remaining) {
          const suffix = n.splitText(remaining);
          start = suffix;
          undo.push(() => {
            n.appendData(suffix.data);
            suffix.remove();
          });
        }
        break;
      }
      remaining -= n.length;
    }
  }
  for (let node: Node | null = start; node && node !== prose; node = node.parentNode) {
    if (node instanceof HTMLElement) {
      const el = node;
      const classes = el.getAttribute('class');
      el.classList.add('column-start');
      if (offset && (el === block || el.tagName === 'P')) el.classList.add('column-continuation');
      undo.push(() => {
        if (classes === null) el.removeAttribute('class');
        else el.setAttribute('class', classes);
      });
    }
    for (let prev = node.previousSibling; prev; ) {
      const before = prev.previousSibling;
      hide(prev);
      prev = before;
    }
  }
  return () => { for (const restore of undo.reverse()) restore(); };
}

// Locate the first character on this line, including a line continued from
// another column. A caret hit near the left margin can be several words in.
function firstOffset(node: Text, left: number, top: number, width: number): number {
  const range = document.createRange();
  let lo = 0;
  let hi = node.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    range.setStart(node, mid);
    range.setEnd(node, mid + 1);
    const r = range.getBoundingClientRect();
    if (r.left < left - 1 || (r.left < left + width && r.top < top - 1)) lo = mid + 1;
    else hi = mid;
  }
  while (lo < node.length && /\s/.test(node.data[lo]!)) lo++;
  return lo;
}

// Restrict Range.getClientRects() to nearby columns even for a book with a
// single very long paragraph. Short runs are cheaper to measure directly.
function selectColumns(range: Range, node: Text, left: number, right: number): void {
  if (node.length < 8192) {
    range.selectNodeContents(node);
    return;
  }
  range.setStart(node, firstOffset(node, left, -Infinity, 0));
  range.setEnd(node, firstOffset(node, right, -Infinity, 0));
}

export function columnTopAnchor(prose: HTMLElement, viewport: DOMRect, hit: ReadingAnchor): ReadingAnchor {
  let block = prose.querySelector<HTMLElement>(`[data-block="${hit.blockIndex}"]`);
  if (!block) return hit;
  // A caret hit can land after a centered heading or a standalone image.
  const blocks = document.createTreeWalker(prose, NodeFilter.SHOW_ELEMENT, {
    acceptNode: el => (el as Element).hasAttribute('data-block') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
  });
  blocks.currentNode = block;
  for (let prev = blocks.previousNode() as HTMLElement | null; prev; prev = blocks.previousNode() as HTMLElement | null) {
    const boxes = prev.getClientRects();
    const last = boxes[boxes.length - 1];
    if (!last || last.right <= viewport.left || last.left >= viewport.right || last.bottom <= viewport.top) break;
    block = prev;
  }
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let base = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    selectColumns(range, node, viewport.left, viewport.right);
    for (const r of range.getClientRects()) {
      if (r.width < 0.1 || r.right <= viewport.left || r.left >= viewport.right ||
          r.bottom <= viewport.top || r.top >= viewport.bottom) continue;
      const offset = firstOffset(node, viewport.left, r.top, viewport.width);
      if (offset < node.length) return buildAnchorFromBlock(hit, block, base + offset, hit.globalPercent);
    }
    base += node.length;
  }
  return block.dataset.block === String(hit.blockIndex) ? hit : buildAnchorFromBlock(hit, block, 0, hit.globalPercent);
}

// A collapsed caret at a column or inline boundary may belong to the previous
// line (or a hidden prefix). Measure the following glyph in its own text node.
export function columnAnchorRect(resolved: AnchorResolutionResult): DOMRect | null {
  const { range, blockEl } = resolved;
  if (range && blockEl && range.startContainer instanceof Text) {
    let node: Text | null = range.startContainer;
    let offset = range.startOffset;
    if (offset === node.length) {
      const text = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
      text.currentNode = node;
      do { node = text.nextNode() as Text | null; } while (node && !node.length);
      offset = 0;
    }
    if (node) {
      const probe = document.createRange();
      probe.setStart(node, offset);
      probe.setEnd(node, offset + 1);
      const rect = probe.getBoundingClientRect();
      if (rect.height) return rect;
    }
  }
  return measureAnchorRect(resolved);
}

interface Line {
  column: number;
  y: number;
  anchor: () => ReadingAnchor;
}

// Measure text fragments near the current position, never the bounding boxes of
// whole paragraphs. Stop after reaching the neighboring column.
export function adjacentColumnAnchor(
  prose: HTMLElement, columns: HTMLElement, current: ReadingAnchor,
  stride: number, steps: number, previousPage = false
): ReadingAnchor | null {
  const resolved = resolveAnchorInContainer(prose, current);
  const block = resolved.blockEl;
  if (!block) return null;
  const origin = columns.getBoundingClientRect();
  const range = document.createRange();
  const target = columnAnchorRect(resolved) ?? block.getClientRects()[0];
  if (!target) return null;
  const columnOf = (rect: DOMRect) => Math.floor((rect.left - origin.left + 1) / stride);
  const column = columnOf(target);
  const tolerance = Math.max(2, Math.min(10, target.height * 0.4));
  const walker = document.createTreeWalker(prose, NodeFilter.SHOW_ELEMENT, {
    acceptNode: el => (el as Element).hasAttribute('data-block') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
  });
  walker.currentNode = block;
  const backwards = steps < 0;
  let previous: Line | undefined;
  let remaining = Math.abs(steps);
  for (let b: HTMLElement | null = block; b; b = (backwards ? walker.previousNode() : walker.nextNode()) as HTMLElement | null) {
    const item = b;
    if (previousPage && item !== block) {
      const boxes = item.getClientRects();
      const last = boxes[boxes.length - 1];
      if (last && columnOf(last) < column - 1) break;
    }
    const lines: Line[] = [];
    const text = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
    let base = 0;
    for (let n = text.nextNode() as Text | null; n; n = text.nextNode() as Text | null) {
      const node = n;
      const start = base;
      const radius = Math.abs(steps);
      selectColumns(range, node, origin.left + (column - radius) * stride, origin.left + (column + radius + 1) * stride);
      for (const r of range.getClientRects()) {
        if (r.width < 0.1 || !r.height) continue;
        const col = columnOf(r);
        if (backwards ? col > column : col < column) continue;
        const last = lines.at(-1);
        if (last && last.column === col && Math.abs(last.y - r.top) < tolerance) continue;
        lines.push({ column: col, y: r.top, anchor: () => buildAnchorFromBlock(current, item,
          start + firstOffset(node, origin.left + col * stride, r.top, stride), current.globalPercent) });
      }
      base += node.length;
    }
    if (!lines.length && (item.matches('img') || item.querySelector('img'))) {
      const r = item.getClientRects()[0];
      if (r) lines.push({ column: columnOf(r), y: r.top, anchor: () => buildAnchorFromBlock(current, item, 0, current.globalPercent) });
    }
    for (const line of backwards ? lines.reverse() : lines) {
      const diff = line.column - column;
      if (backwards ? diff > 0 || (!diff && line.y >= target.top - tolerance)
        : diff < 0 || (!diff && line.y <= target.top + tolerance)) continue;
      if (previousPage) {
        if (diff < -1 || (diff === -1 && line.y < target.top - tolerance)) return previous?.anchor() ?? null;
      } else if (--remaining === 0) return line.anchor();
      previous = line;
    }
  }
  if (previousPage && previous?.column !== column - 1) return null;
  return previous?.anchor() ?? null;
}
