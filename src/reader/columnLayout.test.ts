import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAnchorFromBlock, captureVerticalAnchor, resolveAnchorInContainer } from './anchor';
import { adjacentColumnAnchor, columnTopAnchor, startColumnsAt } from './columnLayout';

const chapter = { chapterId: 'chapter', chapterIndex: 0 };
afterEach(() => {
  vi.restoreAllMocks();
});

describe('column pagination', () => {
  it.each([true, false])(
    'captures a whole first word on scroll to page switches (edge hit %s)',
    (edge) => {
      const doc = document.implementation.createHTMLDocument();
      const prose = doc.createElement('div');
      prose.innerHTML = '<p data-block="1">old leading word</p>';
      const offsetNode = prose.querySelector('p')!.firstChild!;
      Object.defineProperty(doc, 'caretPositionFromPoint', {
        value: (x: number) =>
          x < 1 ? (edge ? { offsetNode, offset: 4 } : null) : { offsetNode, offset: 8 },
      });
      expect(captureVerticalAnchor(prose, 0, chapter, 50).contextAfter).toBe('leading word');
    }
  );

  it('finds the first line under a drawer that intercepts caret probes', () => {
    const prose = document.createElement('div');
    prose.innerHTML = '<p data-block="1">old leading word</p>';
    vi.spyOn(prose.querySelector('p')!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, -20, 120, 40)
    );
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
      return new DOMRect(0, this.startOffset < 4 ? -20 : 0, 8, 20);
    });
    expect(captureVerticalAnchor(prose, 0, chapter, 50).contextAfter).toBe('leading word');
  });

  it('keeps offsets and inline markup when starting mid-link, then restores the entire chapter', () => {
    const prose = document.createElement('div');
    prose.innerHTML =
      '<h2 data-block="0">Title</h2><section><p data-block="1">old <a href="#a"><i>abc</i>def ghi</a> tail</p></section>';
    const initial = prose.innerHTML;
    const block = prose.querySelector('p')!;
    const link = block.querySelector('a')!;
    const anchor = buildAnchorFromBlock(chapter, block, 11, 32);
    const reset = startColumnsAt(prose, block, anchor.charOffset);
    expect(prose.querySelector('h2')!.hidden).toBe(true);
    expect(block.classList.contains('column-continuation')).toBe(true);
    expect(block.textContent).toBe('old abcdef ghi tail');
    expect(link.lastChild?.textContent).toBe('ghi');
    expect(resolveAnchorInContainer(prose, anchor)).toMatchObject({
      charOffset: 11,
      matchQuality: 'exact',
    });
    reset();
    expect(prose.innerHTML).toBe(initial);
    expect(block.querySelector('a')).toBe(link);
  });

  it('uses the leading glyph of a continued line even if the caret hit is several letters in', () => {
    const prose = document.createElement('div');
    prose.innerHTML = '<p data-block="1"><b>old </b>alpha beta gamma</p>';
    const block = prose.querySelector('p')!;
    const rect = (i: number) => new DOMRect(i < 6 ? -120 : 0, i < 6 ? 90 : 0, 80, 20);
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
      return (this.startContainer === block.lastChild
        ? [rect(0), rect(6)]
        : [rect(0)]) as unknown as DOMRectList;
    });
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
      return rect(this.startOffset);
    });
    const hit = buildAnchorFromBlock(chapter, block, 13, 22);
    const anchor = columnTopAnchor(prose, new DOMRect(0, 0, 100, 100), hit);
    expect(anchor).toMatchObject({ charOffset: 10, contextAfter: 'beta gamma' });
  });

  it('keeps an illustration above a caret hit at the top of a new column', () => {
    const prose = document.createElement('div');
    prose.innerHTML = '<img data-block="0"><p data-block="1">after</p>';
    const rect = new DOMRect(12, 0, 70, 45);
    vi.spyOn(prose.querySelector('img')!, 'getClientRects').mockReturnValue([
      rect,
    ] as unknown as DOMRectList);
    const hit = buildAnchorFromBlock(chapter, prose.querySelector('p')!, 1, 20);
    expect(columnTopAnchor(prose, new DOMRect(0, 0, 100, 100), hit).blockIndex).toBe(0);
  });

  it('limits line rectangles to the visible column in long unbroken text', () => {
    const prose = document.createElement('div');
    prose.innerHTML = '<p data-block="0">' + 'a'.repeat(20000) + '</p>';
    const block = prose.querySelector('p')!;
    const hit = buildAnchorFromBlock(chapter, block, 10102, 50);
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
      return new DOMRect((Math.floor(this.startOffset / 100) - 101) * 132, 0, 80, 20);
    });
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
      expect(this.endOffset - this.startOffset).toBe(100);
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    });
    expect(columnTopAnchor(prose, new DOMRect(0, 0, 100, 100), hit).charOffset).toBe(10100);
  });

  it('stops on standalone EPUB illustrations in both directions', () => {
    const prose = document.createElement('div');
    prose.innerHTML = '<p data-block="0">before</p><img data-block="1"><p data-block="2">after</p>';
    const image = prose.querySelector('img')!;
    vi.spyOn(image, 'getClientRects').mockReturnValue([
      new DOMRect(0, 30, 80, 60),
    ] as unknown as DOMRectList);
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
      return new DOMRect(0, this.startContainer.textContent === 'before' ? 0 : 100, 60, 20);
    });
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    });
    for (const step of [1, -1]) {
      const start = step > 0 ? prose.firstElementChild : prose.lastElementChild;
      const anchor = buildAnchorFromBlock(chapter, start!, 0, 20);
      expect(adjacentColumnAnchor(prose, prose, anchor, 132, step)?.blockIndex).toBe(1);
    }
  });

  it('steps exactly one line past a hidden prefix and returns to the same text', () => {
    const prose = document.createElement('div');
    prose.innerHTML = '<p data-block="0">aaa bbb ccc ddd eee</p>';
    const block = prose.querySelector('p')!;
    const current = buildAnchorFromBlock(chapter, block, 4, 30);
    const reset = startColumnsAt(prose, block, 4);
    const rect = (i: number) => new DOMRect(0, i * 20, 70, 20);
    vi.spyOn(block, 'getClientRects').mockReturnValue([
      new DOMRect(0, 0, 100, 80),
    ] as unknown as DOMRectList);
    vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(function (this: Range) {
      return (this.startContainer.parentElement?.hidden
        ? []
        : Array.from(
            { length: Math.ceil((this.startContainer.textContent?.length ?? 0) / 4) },
            (_, i) => rect(i)
          )) as unknown as DOMRectList;
    });
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
      return this.startContainer.parentElement?.hidden
        ? new DOMRect()
        : rect(Math.floor(this.startOffset / 4));
    });
    const next = adjacentColumnAnchor(prose, prose, current, 132, 1);
    expect(next?.charOffset).toBe(8);
    reset();
    expect(adjacentColumnAnchor(prose, prose, next!, 132, -1)?.charOffset).toBe(4);
    expect(adjacentColumnAnchor(prose, prose, current, 132, -1, true)).toBeNull();
  });
});
