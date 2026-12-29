import { h, render } from 'preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PaginatedView } from '@/components/reader/PaginatedView';
import * as chapterLoader from '@/reader/chapterLoader';
import { ReaderView } from '@/components/reader/ReaderView';
import {
  loadReaderSettings,
  putAssetsBatch,
  putBookMetadata,
  putChaptersBatch,
  saveReaderSettings,
} from '@/storage';
import type { ChapterRecord, ReadingAnchor } from '@/types/book';
import {
  buildAnchorFromBlock,
  capturePaginatedAnchor,
  captureVerticalAnchor,
  resolveAnchorInContainer,
  resolveChapterIndexForAnchor,
} from '@/reader/anchor';
import { buildChapterMetrics } from '@/reader/chapterMetrics';
import { getDocumentScrollY, setDocumentScrollY } from '@/reader/scrollChrome';
import {
  makeMeta,
  renderLightReader,
  resetReaderTestState,
  waitForReaderLoaded,
} from './readerFixtures';

function mockModeSwitchLayout(blockSpacing = (_block: HTMLElement) => 300) {
  const origInnerHeight = window.innerHeight;
  const origScrollTo = window.scrollTo;
  const origDocScrollH = Object.getOwnPropertyDescriptor(document.documentElement, 'scrollHeight');
  Object.defineProperty(window, 'innerHeight', { value: 400, configurable: true });
  Object.defineProperty(document.documentElement, 'scrollHeight', {
    value: 3000,
    configurable: true,
  });
  window.scrollTo = ((opts?: ScrollToOptions | number, y?: number) => {
    const top = typeof opts === 'number' ? (y ?? 0) : (opts?.top ?? 0);
    document.documentElement.scrollTop = Math.max(0, Math.round(top));
  }) as unknown as typeof window.scrollTo;
  document.documentElement.scrollTop = 0;

  // Simulate realistic multi-column / vertical document scroll layout geometry in happy-dom.
  // Stage/viewport: 500px wide, 400px tall.
  // Column stride = 500 + 32 = 532px.
  const rectSpy = (el: HTMLElement): DOMRect => {
    const testId = el.getAttribute('data-testid');
    if (testId === 'paginated-viewport') {
      return new DOMRect(0, 0, 500, 400);
    }
    if (testId === 'chapter-scroll-reader' || testId === 'continuous-scroll-reader') {
      const sy = getDocumentScrollY();
      return new DOMRect(0, -sy, 500, 3000);
    }
    if (el.classList.contains('paginated-stage')) {
      return new DOMRect(0, 0, 500, 400);
    }
    if (testId === 'paginated-columns') {
      const m = el.style.transform.match(/translate3d\((-?\d+)px/);
      const tx = m ? Number.parseInt(m[1]!, 10) : 0;
      return new DOMRect(tx, 0, 1564, 400);
    }
    if (el.classList.contains('paginated-prose')) return new DOMRect(0, 0, 1564, 400);
    const blockIdxAttr = el.getAttribute('data-block');
    if (blockIdxAttr !== null) {
      const idx = Number.parseInt(blockIdxAttr, 10);
      const inPaginated = Boolean(el.closest('[data-testid="paginated-columns"]'));
      if (inPaginated) {
        const cols = el.closest('[data-testid="paginated-columns"]') as HTMLElement | null;
        const m = cols?.style.transform.match(/translate3d\((-?\d+)px/);
        const tx = m ? Number.parseInt(m[1]!, 10) : 0;
        // Put each block in its own column (col 0, col 1, col 2) at stride 532px.
        return new DOMRect(tx + idx * 532, 10, 460, 40);
      }
      const scrollY = getDocumentScrollY();
      const sectionEl = el.closest('[data-continuous-chapter]') as HTMLElement | null;
      const chOffset = sectionEl
        ? Number.parseInt(sectionEl.getAttribute('data-continuous-chapter') ?? '0', 10) * 900
        : 0;
      const y = chOffset + idx * blockSpacing(el) + 20 - scrollY;
      return new DOMRect(0, y, 480, 40);
    }
    const contCh = el.getAttribute('data-continuous-chapter');
    if (contCh !== null) {
      const scrollY = getDocumentScrollY();
      const ch = Number.parseInt(contCh, 10);
      return new DOMRect(0, ch * 900 - scrollY, 480, 900);
    }
    return new DOMRect(0, 0, 500, 400);
  };

  const origGetBCR = HTMLElement.prototype.getBoundingClientRect;
  const origGetClientRects = HTMLElement.prototype.getClientRects;
  const origRangeBCR = Range.prototype.getBoundingClientRect;

  HTMLElement.prototype.getBoundingClientRect = function () {
    return rectSpy(this);
  };
  HTMLElement.prototype.getClientRects = function () {
    const r = rectSpy(this);
    return [r] as unknown as DOMRectList;
  };
  Range.prototype.getBoundingClientRect = function () {
    const start = this.startContainer;
    const el = start.nodeType === Node.ELEMENT_NODE ? (start as HTMLElement) : start.parentElement;
    const block = el?.closest('[data-block]') as HTMLElement | null;
    return block ? rectSpy(block) : new DOMRect(0, 0, 0, 0);
  };
  return () => {
    document.documentElement.scrollTop = 0;
    window.scrollTo = origScrollTo;
    Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true });
    if (origDocScrollH) {
      Object.defineProperty(document.documentElement, 'scrollHeight', origDocScrollH);
    }
    HTMLElement.prototype.getBoundingClientRect = origGetBCR;
    HTMLElement.prototype.getClientRects = origGetClientRects;
    Range.prototype.getBoundingClientRect = origRangeBCR;
  };
}

describe('reading anchors', () => {
  beforeEach(resetReaderTestState);

  it('resolves ReadingAnchor by chapterId even if new prologue shifts chapterIndex', () => {
    const updatedBook = makeMeta({
      chapterCount: 4,
      chapterIds: ['prologue', 'intro', 'body-1', 'epilogue'],
    });
    const resolvedIdx = resolveChapterIndexForAnchor(updatedBook, {
      chapterId: 'body-1',
      chapterIndex: 1,
    });
    expect(resolvedIdx).toBe(2);
  });

  it('captures and resolves ReadingAnchor exactly and via fuzzy context search after chapter edits', () => {
    const container = document.createElement('div');
    container.innerHTML = [
      '<p data-block="0">Opening paragraph before anything happened.</p>',
      '<p data-block="1">The quick brown fox jumps over the lazy dog near the river.</p>',
      '<p data-block="2">Closing remark for this chapter.</p>',
    ].join('');

    const block1 = container.querySelector('[data-block="1"]')!;
    const phrase = 'jumps over';
    const offset = (block1.textContent ?? '').indexOf(phrase);
    const anchor: ReadingAnchor = buildAnchorFromBlock(
      { chapterId: 'body-1', chapterIndex: 1 },
      block1,
      offset,
      33.3
    );

    const exact = resolveAnchorInContainer(container, anchor);
    expect(exact.matchQuality).toBe('exact');
    expect(exact.blockIndex).toBe(1);
    expect(exact.charOffset).toBe(offset);

    // Simulate updated edition: a new paragraph inserted before block 1, shifting blockIndex to 2.
    const editedContainer = document.createElement('div');
    editedContainer.innerHTML = [
      '<p data-block="0">Opening paragraph before anything happened.</p>',
      '<p data-block="1">Brand new paragraph inserted by author revision.</p>',
      '<p data-block="2">Updated prefix. The quick brown fox jumps over the lazy dog near the river.</p>',
      '<p data-block="3">Closing remark for this chapter.</p>',
    ].join('');

    const fuzzy = resolveAnchorInContainer(editedContainer, anchor);
    expect(fuzzy.matchQuality).toBe('fuzzy');
    expect(fuzzy.blockIndex).toBe(2);
    expect((fuzzy.blockEl?.textContent ?? '').slice(fuzzy.charOffset)).toMatch(/^jumps over/);
  });

  it('captures live top-left anchor synchronously and preserves exact paragraph position across all 3 reading mode switches', async () => {
    const meta = makeMeta({
      pathHash: 'mode-switch-book',
      chapterCount: 2,
      chapterWeights: [1200, 1200],
      chapterIds: ['ch-0', 'ch-1'],
    });
    const chapters: ChapterRecord[] = [
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Chapter Zero',
        html: [
          '<p data-block="0">Intro paragraph zero.</p>',
          '<p data-block="1">Second paragraph on page one.</p>',
          '<p data-block="2">Target paragraph in chapter zero at top of screen.</p>',
        ].join(''),
        charCount: 120,
        cumulativeCharOffset: 0,
        blockCount: 3,
      },
      {
        pathHash: meta.pathHash,
        chapterIndex: 1,
        chapterId: 'ch-1',
        title: 'Chapter One',
        html: [
          '<p data-block="0">Chapter one opening paragraph.</p>',
          '<p data-block="1">Target paragraph in chapter one at top of screen.</p>',
          '<p data-block="2">Chapter one closing paragraph.</p>',
        ].join(''),
        charCount: 120,
        cumulativeCharOffset: 120,
        blockCount: 3,
      },
    ];
    await putBookMetadata(meta);
    await putChaptersBatch(chapters);

    // Ensure initial mode is paginated.
    const baseSettings = loadReaderSettings();
    saveReaderSettings({ ...baseSettings, readingMode: 'paginated' });

    const host = document.createElement('div');
    document.body.appendChild(host);

    const restoreLayout = mockModeSwitchLayout();

    const flush = async (ms = 25) => {
      await new Promise((r) => setTimeout(r, ms));
    };

    try {
      render(
        h(ReaderView, {
          pathHash: meta.pathHash,
          themeMode: 'light',
          onCycleTheme: () => {},
          isFullscreen: false,
          onFullscreenChange: () => {},
        }),
        host
      );

      await flush(60);

      // Verify initial PaginatedView is mounted and turn twice to reach block 2 (column 2).
      expect(host.querySelector('[data-testid="paginated-reader"]')).not.toBeNull();
      const cols = host.querySelector('[data-testid="paginated-columns"]') as HTMLElement;
      expect(cols).not.toBeNull();

      // Advance to page 3 (block 2) via keyboard ArrowRight.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await flush(20);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await flush(20);

      // Verify paginated-columns moved to column 2 (-1064px).
      expect(
        host.querySelector('[data-testid="paginated-columns"]')?.getAttribute('style')
      ).toContain('translate3d(-1064px');

      // Open drawer to switch reading modes cleanly across Paginated -> Chapter Scroll -> Continuous Scroll -> Paginated
      const switchMode = async (nextMode: 'paginated' | 'chapter-scroll' | 'continuous-scroll') => {
        (host.querySelector('[data-testid="reader-menu-btn"]') as HTMLButtonElement).click();
        await flush(15);
        const modeSelect = host.querySelector(
          '[data-testid="reading-mode-select"]'
        ) as HTMLSelectElement;
        modeSelect.value = nextMode;
        modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
        const closeBtn = host.querySelector(
          '[data-testid="reader-drawer"] button[aria-label]'
        ) as HTMLButtonElement | null;
        closeBtn?.click();
      };

      // 1) Switch Paginated -> Chapter Scroll: should scroll window immediately to block 2 (y = 2*300 + 20 = 620).
      const reload = vi.spyOn(chapterLoader, 'loadBookChapter');
      await switchMode('chapter-scroll');
      await vi.waitFor(() => expect(getDocumentScrollY()).toBe(620));
      expect(reload).not.toHaveBeenCalled();
      reload.mockRestore();

      const chScroll = host.querySelector('[data-testid="chapter-scroll-reader"]') as HTMLElement;
      expect(chScroll).not.toBeNull();
      expect(getDocumentScrollY()).toBe(620);

      // 2) Scroll Chapter Scroll to block 1 (y = 320) WITHOUT firing scroll event (simulating rapid switch before RAF),
      // then switch Chapter Scroll -> Continuous Scroll: live anchor must capture block 1 and scroll Continuous to it!
      setDocumentScrollY(308);
      await switchMode('continuous-scroll');
      await flush(60);

      const contScroll = host.querySelector(
        '[data-testid="continuous-scroll-reader"]'
      ) as HTMLElement;
      expect(contScroll).not.toBeNull();
      expect(getDocumentScrollY()).toBe(320);

      // 3) Scroll Continuous Scroll into Chapter 1, block 1 (chOffset=900 + 1*300 + 20 - 12 = 1208) WITHOUT firing scroll event,
      // then switch Continuous Scroll -> Paginated: live anchor must capture Chapter 1 block 1 and open Paginated on page 2 (column 1)!
      setDocumentScrollY(1208);
      await switchMode('paginated');
      await flush(60);

      const nextCols = host.querySelector('[data-testid="paginated-columns"]') as HTMLElement;
      expect(nextCols).not.toBeNull();
      expect(host.querySelector('[data-testid="reader-compact-header"]')?.textContent).toContain(
        'Chapter One'
      );
      expect(nextCols.style.transform).toContain('translate3d(-532px');

      // Direct capture helpers sanity check for block-level top-left detection.
      const prose = host.querySelector('[data-testid="reader-chapter-content"]') as HTMLElement;
      const pagAnchor = capturePaginatedAnchor(
        prose,
        new DOMRect(0, 0, 500, 400),
        chapters[1]!,
        66.7
      );
      expect(pagAnchor.blockIndex).toBe(1);
      expect(pagAnchor.chapterIndex).toBe(1);

      const vertContainer = document.createElement('div');
      vertContainer.innerHTML = chapters[1]!.html;
      document.body.appendChild(vertContainer);
      const vertAnchor = captureVerticalAnchor(vertContainer, 310, chapters[1]!, 50);
      expect(vertAnchor.blockIndex).toBe(1);
      vertContainer.remove();
    } finally {
      render(null, host);
      host.remove();
      restoreLayout();
    }
  });

  it.each(['chapter-scroll', 'continuous-scroll'] as const)(
    'keeps the visible paragraph when Ctrl+wheel reflows %s',
    async (readingMode) => {
      const meta = makeMeta({ chapterCount: 1, chapterIds: ['ch-0'], chapterWeights: [120] });
      await putBookMetadata(meta);
      await putChaptersBatch([
        {
          pathHash: meta.pathHash,
          chapterIndex: 0,
          chapterId: 'ch-0',
          title: 'Chapter',
          html: '<p data-block="0">First paragraph.</p><p data-block="1">Keep this paragraph at the top after zoom.</p>',
          charCount: 120,
          cumulativeCharOffset: 0,
          blockCount: 2,
        },
      ]);
      saveReaderSettings({ ...loadReaderSettings(), readingMode, fontSize: 18 });
      const host = document.body.appendChild(document.createElement('div'));
      const restoreLayout = mockModeSwitchLayout((block) => {
        const viewport = block.closest<HTMLElement>('.chapter-scroll-viewport');
        return viewport?.style.getPropertyValue('--reader-font-size') === '19px' ? 350 : 300;
      });

      try {
        renderLightReader(host, meta.pathHash, false);
        await waitForReaderLoaded(host);
        setDocumentScrollY(308);
        const target = host.querySelector('[data-block="1"]')!;
        const zoom = new WheelEvent('wheel', {
          deltaY: -100,
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(zoom, 'ctrlKey', { value: true });
        target.dispatchEvent(zoom);
        expect(zoom.defaultPrevented).toBe(true);
        await vi.waitFor(() => expect(getDocumentScrollY()).toBe(370));
      } finally {
        render(null, host);
        host.remove();
        restoreLayout();
      }
    }
  );

  it('recomputes the previous chapter end after an image loads without pinning the provisional text', async () => {
    const book = makeMeta({ pathHash: 'illustrated', chapterCount: 1, chapterWeights: [40] });
    const chapter: ChapterRecord = {
      pathHash: book.pathHash,
      chapterIndex: 0,
      chapterId: 'ch-0',
      title: 'Illustrated',
      html: '<div data-block="0"><img data-asset="a"></div><p data-block="1">Body</p>',
      charCount: 4,
      cumulativeCharOffset: 0,
      blockCount: 2,
    };
    await putAssetsBatch([
      { pathHash: book.pathHash, assetId: 'a', mimeType: 'image/png', blob: new Blob(['image']) },
    ]);
    const original = URL.createObjectURL;
    const revoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:picture';
    URL.revokeObjectURL = () => {};
    let pages = 2;
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        return new DOMRect(
          0,
          0,
          this.classList.contains('paginated-prose') ? pages * 792 - 32 : 760,
          600
        );
      });
    const host = document.body.appendChild(document.createElement('div'));
    const onLocationChange = vi.fn();
    try {
      render(
        h(PaginatedView, {
          book,
          chapter,
          metrics: buildChapterMetrics(book),
          animation: 'none',
          fontSize: 18,
          initialTarget: { kind: 'end', chapterIndex: 0, revision: 1 },
          turnRequest: null,
          enableTapZones: false,
          enableSwipe: false,
          enablePinchZoom: false,
          onLocationChange,
          onRequestChapter: vi.fn(),
          onOpenFootnote: vi.fn(),
          onTapZone: vi.fn(),
          onFontSizeChange: vi.fn(),
        }),
        host
      );
      await vi.waitFor(() => {
        expect(host.querySelector('img')?.src).toBe('blob:picture');
        // Virtual pages (weight 40 / 1024 chars per page), not the 2 rendered columns.
        expect(onLocationChange).toHaveBeenLastCalledWith(
          expect.objectContaining({ pageInChapter: 1, totalPagesInChapter: 1 })
        );
      });
      const callsBeforeLoad = onLocationChange.mock.calls.length;
      pages = 3;
      host.querySelector('img')!.dispatchEvent(new Event('load'));
      // The image load re-measures and re-emits, but the reported
      // chapter pages stay virtual (1) instead of following the
      // rendered column count to 3.
      await vi.waitFor(() =>
        expect(onLocationChange.mock.calls.length).toBeGreaterThan(callsBeforeLoad)
      );
      expect(onLocationChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ pageInChapter: 1, totalPagesInChapter: 1 })
      );
      expect(host.querySelector('[hidden]')).toBeNull();
    } finally {
      render(null, host);
      host.remove();
      rect.mockRestore();
      URL.createObjectURL = original;
      URL.revokeObjectURL = revoke;
    }
  });
});
