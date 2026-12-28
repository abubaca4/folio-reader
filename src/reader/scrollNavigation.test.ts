import 'fake-indexeddb/auto';
import { type ComponentProps, h, render } from 'preact';
import { expect, it, vi } from 'vitest';
import { ChapterScrollView } from '@/components/reader/ChapterScrollView';
import { ContinuousScrollView } from '@/components/reader/ContinuousScrollView';
import { parserVersion } from '@/parsers/core/parserVersion';
import { putBookMetadata, putChaptersBatch } from '@/storage';
import type { BookMetadata, ChapterRecord, ReadingAnchor } from '@/types/book';
import { buildAnchorFromBlock } from './anchor';
import * as chapterLoader from './chapterLoader';
import { buildChapterMetrics } from './chapterMetrics';
import { getDocumentScrollY } from './scrollChrome';

function renderScrollReader(
  mode: 'chapter' | 'continuous',
  host: HTMLElement,
  chapter: ChapterRecord,
  common: Omit<ComponentProps<typeof ChapterScrollView>, 'chapter' | 'onRequestChapter'>
) {
  render(
    mode === 'chapter'
      ? h(ChapterScrollView, { ...common, chapter, onRequestChapter: vi.fn() })
      : h(ContinuousScrollView, { ...common, initialChapterIndex: 0 }),
    host
  );
}

it.each(['chapter', 'continuous'] as const)(
  'aligns to a fragment when geometry changes and yields to the reader (%s)',
  async (mode) => {
    const book: BookMetadata = {
      pathHash: `position-${mode}`,
      relativePath: 'book.epub',
      fileName: 'book.epub',
      format: 'epub',
      parserVersion: parserVersion('epub'),
      title: 'Book',
      authors: [],
      genres: [],
      isPinned: false,
      lastOpenedAt: 1,
      addedAt: 1,
      chapterCount: 1,
      totalChars: 30,
      fileSize: 1024,
      toc: [],
    };
    const chapter: ChapterRecord = {
      pathHash: book.pathHash,
      chapterIndex: 0,
      chapterId: 'chapter',
      title: 'Chapter',
      html: '<p id="target" data-block="0">Target paragraph</p>',
      charCount: 30,
      cumulativeCharOffset: 0,
      blockCount: 1,
    };
    await putBookMetadata(book);
    await putChaptersBatch([chapter]);
    const host = document.body.appendChild(document.createElement('div'));
    let targetTop = 500;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const pageY = this.id === 'target' ? targetTop : 0;
      return new DOMRect(0, pageY - getDocumentScrollY(), 400, this.id === 'target' ? 20 : 2000);
    });
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
      this: HTMLElement
    ) {
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    });
    const common = {
      book,
      metrics: buildChapterMetrics(book, [chapter]),
      fontSize: 18,
      initialTarget: {
        kind: 'fragment' as const,
        chapterIndex: 0,
        revision: 1,
        anchorId: 'target',
      },
      turnRequest: null,
      onLocationChange: vi.fn(),
      onOpenFootnote: vi.fn(),
    };
    try {
      renderScrollReader(mode, host, chapter, common);
      await vi.waitFor(() => expect(getDocumentScrollY()).toBe(500));

      const frames: FrameRequestCallback[] = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        frames.push(callback);
        return frames.length;
      });
      targetTop = 580;
      window.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('resize'));
      expect(frames).toHaveLength(1);
      frames.shift()?.(0);
      expect(getDocumentScrollY()).toBe(580);
      expect(frames).toHaveLength(0);

      const viewport = host.querySelector('.chapter-scroll-viewport')!;
      viewport.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 10 }));
      targetTop = 650;
      window.dispatchEvent(new Event('resize'));
      expect(frames).toHaveLength(0);
      expect(getDocumentScrollY()).toBe(580);
    } finally {
      render(null, host);
      host.remove();
      document.documentElement.scrollTop = 0;
      vi.restoreAllMocks();
    }
  }
);

it.each([
  ['chapter', 'wrapped text'],
  ['chapter', 'adjacent inline text'],
  ['continuous', 'wrapped text'],
  ['continuous', 'adjacent inline text'],
] as const)('aligns a saved anchor to its character in %s mode (%s)', async (mode, layout) => {
  const book: BookMetadata = {
    pathHash: `position-anchor-${mode}-${layout}`,
    relativePath: 'book.epub',
    fileName: 'book.epub',
    format: 'epub',
    parserVersion: parserVersion('epub'),
    title: 'Book',
    authors: [],
    genres: [],
    isPinned: false,
    lastOpenedAt: 1,
    addedAt: 1,
    chapterCount: 1,
    totalChars: 10,
    fileSize: 1024,
    toc: [],
  };
  const inline = layout === 'adjacent inline text';
  const chapter: ChapterRecord = {
    pathHash: book.pathHash,
    chapterIndex: 0,
    chapterId: 'chapter',
    title: 'Chapter',
    html: `<p data-block="0">${inline ? '<em>Alpha </em><strong>beta</strong>' : 'Alpha beta'}</p>`,
    charCount: 10,
    cumulativeCharOffset: 0,
    blockCount: 1,
  };
  await putBookMetadata(book);
  await putChaptersBatch([chapter]);
  const fixture = document.createElement('div');
  fixture.innerHTML = chapter.html;
  const anchor = buildAnchorFromBlock(chapter, fixture.firstElementChild!, 6, 60);
  const host = document.body.appendChild(document.createElement('div'));
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
    const offset = inline ? 0 : 6;
    const glyph =
      this.startContainer.nodeValue === (inline ? 'beta' : 'Alpha beta') &&
      this.startOffset === offset &&
      this.endOffset === offset + 1;
    return new DOMRect(0, (glyph ? 520 : 500) - getDocumentScrollY(), glyph ? 9 : 0, 20);
  });
  const anchorCaptureRef: { current: (() => ReadingAnchor | null) | null } = { current: null };
  const common = {
    book,
    metrics: buildChapterMetrics(book, [chapter]),
    fontSize: 18,
    initialTarget: {
      kind: 'anchor' as const,
      chapterIndex: 0,
      revision: 1,
      anchor,
      fromModeSwitch: true,
    },
    anchorCaptureRef,
    turnRequest: null,
    onLocationChange: vi.fn(),
    onOpenFootnote: vi.fn(),
  };
  try {
    renderScrollReader(mode, host, chapter, common);
    await vi.waitFor(() => expect(getDocumentScrollY()).toBe(520));
    // The new layout can wrap differently. Keep the original character on
    // the return trip, then resume live capture as soon as the reader moves.
    expect(anchorCaptureRef.current?.()).toEqual(anchor);
    expect(common.onLocationChange).toHaveBeenLastCalledWith(expect.objectContaining({ anchor }));
    host
      .querySelector('.chapter-scroll-viewport')!
      .dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 30 }));
    expect(anchorCaptureRef.current?.()).not.toEqual(anchor);
  } finally {
    render(null, host);
    host.remove();
    document.documentElement.scrollTop = 0;
    vi.restoreAllMocks();
  }
});

it('realigns the continuous target when a preceding chapter finishes loading', async () => {
  const book: BookMetadata = {
    pathHash: 'position-late-neighbor',
    relativePath: 'book.epub',
    fileName: 'book.epub',
    format: 'epub',
    parserVersion: parserVersion('epub'),
    title: 'Book',
    authors: [],
    genres: [],
    isPinned: false,
    lastOpenedAt: 1,
    addedAt: 1,
    chapterCount: 2,
    totalChars: 60,
    fileSize: 1024,
    toc: [],
  };
  const chapters: ChapterRecord[] = [0, 1].map((chapterIndex) => ({
    pathHash: book.pathHash,
    chapterIndex,
    chapterId: `chapter-${chapterIndex}`,
    title: 'Chapter',
    html: `<p id="target-${chapterIndex}" data-block="0">Target paragraph</p>`,
    charCount: 30,
    cumulativeCharOffset: chapterIndex * 30,
    blockCount: 1,
  }));
  let resolveNeighbor!: (chapter: ChapterRecord) => void;
  const neighbor = new Promise<ChapterRecord>((resolve) => {
    resolveNeighbor = resolve;
  });
  vi.spyOn(chapterLoader, 'loadBookChapter').mockImplementation(async (_book, index) =>
    index === 0 ? neighbor : chapters[index]
  );
  const host = document.body.appendChild(document.createElement('div'));
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    const pageY = this.id === 'target-1' ? 500 + (host.querySelector('#target-0') ? 240 : 0) : 0;
    return new DOMRect(0, pageY - getDocumentScrollY(), 400, this.id ? 20 : 2000);
  });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
    this: HTMLElement
  ) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  try {
    render(
      h(ContinuousScrollView, {
        book,
        metrics: buildChapterMetrics(book, chapters),
        fontSize: 18,
        initialChapterIndex: 1,
        initialTarget: { kind: 'fragment', chapterIndex: 1, revision: 1, anchorId: 'target-1' },
        turnRequest: null,
        onLocationChange: vi.fn(),
        onOpenFootnote: vi.fn(),
      }),
      host
    );
    await vi.waitFor(() => expect(getDocumentScrollY()).toBe(500));
    resolveNeighbor(chapters[0]!);
    await vi.waitFor(() => expect(getDocumentScrollY()).toBe(740));
  } finally {
    render(null, host);
    host.remove();
    document.documentElement.scrollTop = 0;
    vi.restoreAllMocks();
  }
});
