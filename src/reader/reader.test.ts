import 'fake-indexeddb/auto';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { h, render } from 'preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BookPropertiesModal } from '@/components/reader/BookPropertiesModal';
import { FootnoteOverlay } from '@/components/reader/FootnoteOverlay';
import { PaginatedView } from '@/components/reader/PaginatedView';
import { ReaderView } from '@/components/reader/ReaderView';
import { SettingsView } from '@/components/SettingsView';
import { ingestFromOpfs } from '@/parsers/ingestService';
import {
  DEFAULT_TAP_ZONES,
  IndexedDBFallbackFileStore,
  loadReaderSettings,
  putAssetsBatch,
  putBookMetadata,
  putChaptersBatch,
  resetFolioDBForTests,
  resetSettingsMemoryFallbackForTests,
  saveReaderSettings,
} from '@/storage';
import type { BookMetadata, ChapterRecord, ReadingAnchor } from '@/types/book';
import {
  buildAnchorFromBlock,
  capturePaginatedAnchor,
  captureVerticalAnchor,
  resolveAnchorInContainer,
  resolveChapterIndexForAnchor,
} from './anchor';
import { searchBook } from './bookSearch';
import {
  buildChapterMetrics,
  computeGlobalPercent,
  getChapterTickPercents,
  getChapterTocStats,
  globalPercentToLocation,
  virtualPageToLocation,
} from './chapterMetrics';
import { clampColumnWidthPx, computeNextHeaderOffset } from './scrollChrome';

function makeMeta(overrides?: Partial<BookMetadata>): BookMetadata {
  return {
    pathHash: 'book-1',
    relativePath: 'local/book-1.fb2',
    fileName: 'book-1.fb2',
    format: 'fb2',
    title: 'Test Book',
    authors: ['Author'],
    genres: [],
    chapterCount: 3,
    totalChars: 6000,
    fileSize: 1024,
    isPinned: false,
    lastOpenedAt: 1000,
    addedAt: 1000,
    chapterWeights: [1500, 3000, 1500],
    chapterIds: ['intro', 'body-1', 'epilogue'],
    toc: [],
    ...overrides,
  };
}

describe('reader metrics, anchoring, search & settings', () => {
  beforeEach(async () => {
    resetFolioDBForTests();
    const dbs = await indexedDB.databases();
    for (const info of dbs) {
      if (info.name) {
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.deleteDatabase(info.name!);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
          req.onblocked = () => resolve();
        });
      }
    }
    resetSettingsMemoryFallbackForTests();
    if (typeof window.localStorage?.clear === 'function') {
      window.localStorage.clear();
    }
  });

  it('computes chapter metrics, virtual pages, ticks, and round-trips percent locations', () => {
    const meta = makeMeta();
    const metrics = buildChapterMetrics(meta);
    expect(metrics.totalWeight).toBe(6000);
    expect(metrics.totalVirtualPages).toBe(4);
    expect(metrics.cumulativeStarts).toEqual([0, 1500, 4500]);

    expect(computeGlobalPercent(metrics, 1, 0.5)).toBe(50);
    expect(globalPercentToLocation(metrics, 50)).toEqual({
      chapterIndex: 1,
      chapterFraction: 0.5,
    });

    const pageLoc = virtualPageToLocation(metrics, 3);
    expect(pageLoc.chapterIndex).toBe(1);
    expect(getChapterTocStats(metrics, 1)).toEqual({
      startPercent: 25,
      startPage: 2,
      pageLength: 2,
    });
    expect(getChapterTickPercents(metrics)).toEqual([25, 75]);
  });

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

  it('persists tap grid defaults and overrides in ReaderSettings', () => {
    const defaults = loadReaderSettings();
    expect(defaults.readingMode).toBe('paginated');
    expect(defaults.tapZones).toEqual(DEFAULT_TAP_ZONES);

    saveReaderSettings({
      ...defaults,
      readingMode: 'continuous-scroll',
      fontSize: 22,
      tapZones: { ...defaults.tapZones, bottomCenter: 'bookmark' },
    });

    const reloaded = loadReaderSettings();
    expect(reloaded.readingMode).toBe('continuous-scroll');
    expect(reloaded.fontSize).toBe(22);
    expect(reloaded.tapZones.bottomCenter).toBe('bookmark');
  });

  it('searches across FB2 and uncached EPUB chapters from beginning or current position', async () => {
    const store = new IndexedDBFallbackFileStore();
    const writer = new ZipWriter(new BlobWriter('application/epub+zip'), { useWebWorkers: false });
    await writer.add('mimetype', new TextReader('application/epub+zip'));
    await writer.add(
      'META-INF/container.xml',
      new TextReader(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`)
    );
    await writer.add(
      'content.opf',
      new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Search EPUB</dc:title></metadata>
  <manifest>
    <item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c0"/><itemref idref="c1"/></spine>
</package>`)
    );
    await writer.add(
      'c0.xhtml',
      new TextReader('<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Alpha starlight beacon.</p></body></html>')
    );
    await writer.add(
      'c1.xhtml',
      new TextReader('<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Beta starlight horizon.</p></body></html>')
    );
    const epubBlob = await writer.close();
    await store.writeFromStream('raw_search_epub', epubBlob.stream());

    const result = await ingestFromOpfs(
      { opfsKey: 'raw_search_epub', relativePath: 'local/search.epub', fileName: 'search.epub' },
      store
    );
    expect(result.kind).toBe('book');
    if (result.kind !== 'book') return;

    // Mock getPlatform().fileStore to our IndexedDBFallbackFileStore? Wait: default platform uses OPFS/fallback,
    // wait: getPlatform().fileStore in test env without browser OPFS falls back to IndexedDBFallbackFileStore automatically!
    const metrics = buildChapterMetrics(result.metadata);
    const fromStart = await searchBook({
      book: result.metadata,
      metrics,
      query: 'starlight',
      fromBeginning: true,
      currentChapterIndex: 1,
    });
    expect(fromStart.map((m) => m.chapterIndex)).toEqual([0, 1]);

    const fromCurrent = await searchBook({
      book: result.metadata,
      metrics,
      query: 'starlight',
      fromBeginning: false,
      currentChapterIndex: 1,
    });
    expect(fromCurrent.map((m) => m.chapterIndex)).toEqual([1, 0]);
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

    // Simulate realistic multi-column / vertical scroll layout geometry in happy-dom.
    // Stage/viewport: 500px wide, 400px tall at (0, 0).
    // Column stride = 500 + 32 = 532px.
    const rectSpy = (el: HTMLElement): DOMRect => {
      const testId = el.getAttribute('data-testid');
      if (testId === 'paginated-viewport' || testId === 'chapter-scroll-reader' || testId === 'continuous-scroll-reader') {
        return new DOMRect(0, 0, 500, 400);
      }
      if (el.classList.contains('paginated-stage')) {
        return new DOMRect(0, 0, 500, 400);
      }
      if (testId === 'paginated-columns') {
        const m = el.style.transform.match(/translate3d\((-?\d+)px/);
        const tx = m ? Number.parseInt(m[1]!, 10) : 0;
        return new DOMRect(tx, 0, 1564, 400);
      }
      if (el.classList.contains('paginated-end-sentinel')) {
        const cols = el.closest('[data-testid="paginated-columns"]') as HTMLElement | null;
        const m = cols?.style.transform.match(/translate3d\((-?\d+)px/);
        const tx = m ? Number.parseInt(m[1]!, 10) : 0;
        return new DOMRect(tx + 1064, 300, 1, 1);
      }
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
        const scroller = el.closest('.chapter-scroll-viewport') as HTMLElement | null;
        const scrollTop = scroller?.scrollTop ?? 0;
        const sectionEl = el.closest('[data-continuous-chapter]') as HTMLElement | null;
        const chOffset = sectionEl
          ? Number.parseInt(sectionEl.getAttribute('data-continuous-chapter') ?? '0', 10) * 900
          : 0;
        const y = chOffset + idx * 300 + 20 - scrollTop;
        return new DOMRect(0, y, 480, 40);
      }
      const contCh = el.getAttribute('data-continuous-chapter');
      if (contCh !== null) {
        const scroller = el.closest('.chapter-scroll-viewport') as HTMLElement | null;
        const scrollTop = scroller?.scrollTop ?? 0;
        const ch = Number.parseInt(contCh, 10);
        return new DOMRect(0, ch * 900 - scrollTop, 480, 900);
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
      const el =
        start.nodeType === Node.ELEMENT_NODE
          ? (start as HTMLElement)
          : start.parentElement;
      const block = el?.closest('[data-block]') as HTMLElement | null;
      return block ? rectSpy(block) : new DOMRect(0, 0, 0, 0);
    };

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
      expect(host.querySelector('[data-testid="paginated-columns"]')?.getAttribute('style')).toContain(
        'translate3d(-1064px'
      );

      // 1) Switch Paginated -> Chapter Scroll: should scroll immediately to block 2 (y = 2*300 + 20 = 620 -> scrollTop = 608).
      const modeSelect = host.querySelector('[data-testid="reading-mode-select"]') as HTMLSelectElement;
      modeSelect.value = 'chapter-scroll';
      modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await flush(40);

      const chScroll = host.querySelector('[data-testid="chapter-scroll-reader"]') as HTMLElement;
      expect(chScroll).not.toBeNull();
      expect(chScroll.scrollTop).toBe(608);

      // 2) Scroll Chapter Scroll to block 1 (y = 320) WITHOUT firing scroll event (simulating rapid switch before RAF),
      // then switch Chapter Scroll -> Continuous Scroll: live anchor must capture block 1 and scroll Continuous to it!
      chScroll.scrollTop = 308;
      modeSelect.value = 'continuous-scroll';
      modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await flush(60);

      const contScroll = host.querySelector('[data-testid="continuous-scroll-reader"]') as HTMLElement;
      expect(contScroll).not.toBeNull();
      expect(contScroll.scrollTop).toBe(308);

      // 3) Scroll Continuous Scroll into Chapter 1, block 1 (chOffset=900 + 1*300 + 20 - 12 = 1208) WITHOUT firing scroll event,
      // then switch Continuous Scroll -> Paginated: live anchor must capture Chapter 1 block 1 and open Paginated on page 2 (column 1)!
      contScroll.scrollTop = 1208;
      modeSelect.value = 'paginated';
      modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await flush(60);

      const nextCols = host.querySelector('[data-testid="paginated-columns"]') as HTMLElement;
      expect(nextCols).not.toBeNull();
      expect(host.querySelector('[data-testid="reader-compact-header"]')?.textContent).toContain('Chapter One');
      expect(nextCols.style.transform).toContain('translate3d(-532px');

      // Direct capture helpers sanity check for block-level top-left detection.
      const prose = host.querySelector('[data-testid="reader-chapter-content"]') as HTMLElement;
      const pagAnchor = capturePaginatedAnchor(prose, new DOMRect(0, 0, 500, 400), chapters[1]!, 66.7);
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
      HTMLElement.prototype.getBoundingClientRect = origGetBCR;
      HTMLElement.prototype.getClientRects = origGetClientRects;
      Range.prototype.getBoundingClientRect = origRangeBCR;
    }
  });

  it('supports desktop Paginated wheel paging (with cooldown + threshold) and left/right 30% click zones', async () => {
    const meta = makeMeta({
      pathHash: 'desktop-ux-book',
      chapterCount: 1,
      chapterWeights: [1500],
      chapterIds: ['ch-0'],
    });
    const chapter: ChapterRecord = {
      pathHash: meta.pathHash,
      chapterIndex: 0,
      chapterId: 'ch-0',
      title: 'Desktop UX Chapter',
      html: [
        '<p data-block="0">Paragraph 0 with <a href="https://example.com">link</a> and <a href="#fn-1" data-footnote="n1">[1]</a>.</p>',
        '<p data-block="1">Paragraph 1 text.</p>',
        '<p data-block="2">Paragraph 2 text.</p>',
      ].join(''),
      charCount: 120,
      cumulativeCharOffset: 0,
      blockCount: 3,
    };
    const metrics = buildChapterMetrics(meta);

    const origInnerWidth = window.innerWidth;
    const origGetBCR = HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    HTMLElement.prototype.getBoundingClientRect = function () {
      const testId = this.getAttribute('data-testid');
      if (this.classList.contains('paginated-stage') || testId === 'paginated-viewport') {
        return new DOMRect(0, 0, 760, 600);
      }
      if (testId === 'paginated-columns') {
        return new DOMRect(0, 0, 2344, 600);
      }
      if (this.classList.contains('paginated-end-sentinel')) {
        return new DOMRect(1584, 300, 1, 1);
      }
      return new DOMRect(0, 0, 760, 600);
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const onOpenFootnote = vi.fn();
    let nowMs = 1000;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    try {
      render(
        h(PaginatedView, {
          book: meta,
          chapter,
          metrics,
          animation: 'none',
          fontSize: 18,
          initialTarget: { kind: 'start', chapterIndex: 0, revision: 1 },
          turnRequest: null,
          enableTapZones: true,
          enableSwipe: true,
          enablePinchZoom: true,
          onRequestChapter: () => {},
          onLocationChange: () => {},
          onOpenFootnote,
          onTapZone: () => {},
          onFontSizeChange: () => {},
        }),
        host
      );
      await new Promise((r) => setTimeout(r, 20));

      const stage = host.querySelector('.paginated-stage') as HTMLElement;
      const getTx = () =>
        (host.querySelector('[data-testid="paginated-columns"]') as HTMLElement).style.transform;

      expect(getTx()).toContain('translate3d(-0px');

      // Tiny wheel delta below threshold (< 18) does not turn page.
      stage.dispatchEvent(new WheelEvent('wheel', { deltaY: 8, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 10));
      expect(getTx()).toContain('translate3d(-0px');

      // Wheel down turns 1 page forward; immediate second notch within 280ms cooldown is ignored.
      stage.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }));
      nowMs += 80;
      stage.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(getTx()).toContain('translate3d(-792px');

      // After cooldown (>= 280ms), wheel down turns to page 3 (-1584px).
      nowMs += 300;
      stage.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(getTx()).toContain('translate3d(-1584px');

      // Wheel up turns back 1 page (-792px).
      nowMs += 300;
      stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(getTx()).toContain('translate3d(-792px');

      // Middle 40% click (clientX = 380 of 760) does NOT turn page.
      stage.dispatchEvent(new MouseEvent('click', { clientX: 380, clientY: 200, button: 0, bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
      expect(getTx()).toContain('translate3d(-792px');

      // Left 30% click (clientX = 100) turns to previous page (0px).
      stage.dispatchEvent(new MouseEvent('click', { clientX: 100, clientY: 200, button: 0, bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
      expect(getTx()).toContain('translate3d(-0px');

      // Right 30% click (clientX = 700) turns to next page (-792px).
      stage.dispatchEvent(new MouseEvent('click', { clientX: 700, clientY: 200, button: 0, bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
      expect(getTx()).toContain('translate3d(-792px');

      // Clicking a footnote link opens footnote instead of turning page.
      const fnLink = host.querySelector('a[data-footnote="n1"]') as HTMLElement;
      fnLink.dispatchEvent(new MouseEvent('click', { clientX: 700, clientY: 200, button: 0, bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
      expect(onOpenFootnote).toHaveBeenCalledWith('n1');
      expect(getTx()).toContain('translate3d(-792px');

      // Clicking a regular link in right 30% does NOT turn page.
      const extLink = host.querySelector('a[href="https://example.com"]') as HTMLElement;
      extLink.dispatchEvent(new MouseEvent('click', { clientX: 700, clientY: 200, button: 0, bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
      expect(getTx()).toContain('translate3d(-792px');

      // Active text selection ignores left/right 30% clicks.
      const selSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
        isCollapsed: false,
        toString: () => 'Selected phrase',
      } as unknown as Selection);
      stage.dispatchEvent(new MouseEvent('click', { clientX: 100, clientY: 200, button: 0, bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
      expect(getTx()).toContain('translate3d(-792px');
      selSpy.mockRestore();

      // Pinch-to-zoom is disabled in Web PWA mode (!isTauri()).
      const onFontSizeChange = vi.fn();
      render(
        h(PaginatedView, {
          book: meta,
          chapter,
          metrics,
          animation: 'none',
          fontSize: 18,
          initialTarget: { kind: 'start', chapterIndex: 0, revision: 2 },
          turnRequest: null,
          enableTapZones: true,
          enableSwipe: true,
          enablePinchZoom: true,
          onRequestChapter: () => {},
          onLocationChange: () => {},
          onOpenFootnote,
          onTapZone: () => {},
          onFontSizeChange,
        }),
        host
      );
      stage.dispatchEvent(
        new TouchEvent('touchstart', {
          touches: [
            { clientX: 100, clientY: 100 } as Touch,
            { clientX: 200, clientY: 100 } as Touch,
          ],
          bubbles: true,
        })
      );
      stage.dispatchEvent(
        new TouchEvent('touchmove', {
          touches: [
            { clientX: 50, clientY: 100 } as Touch,
            { clientX: 250, clientY: 100 } as Touch,
          ],
          bubbles: true,
        })
      );
      expect(onFontSizeChange).not.toHaveBeenCalled();
    } finally {
      dateSpy.mockRestore();
      render(null, host);
      host.remove();
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
      HTMLElement.prototype.getBoundingClientRect = origGetBCR;
    }
  });

  it('blurs toolbar controls after interaction and hides mobile exit-fullscreen pill when a tap zone handles fullscreen', async () => {
    const meta = makeMeta({ pathHash: 'polish-reader-book', chapterCount: 1, chapterWeights: [1200] });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Polish Ch',
        html: '<p data-block="0">Body text</p>',
        charCount: 120,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    const base = loadReaderSettings();
    saveReaderSettings({
      ...base,
      readingMode: 'paginated',
      enableTapZones: true,
      tapZones: { ...DEFAULT_TAP_ZONES, middleCenter: 'toggleChrome' },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    let isFullscreen = false;
    const renderView = () =>
      render(
        h(ReaderView, {
          pathHash: meta.pathHash,
          themeMode: 'light',
          onCycleTheme: () => {},
          isFullscreen,
          onFullscreenChange: (next) => {
            isFullscreen = next;
            renderView();
          },
        }),
        host
      );

    try {
      renderView();
      await new Promise((r) => setTimeout(r, 40));

      const animSelect = host.querySelector('[data-testid="page-animation-select"]') as HTMLSelectElement;
      animSelect.focus();
      expect(document.activeElement).toBe(animSelect);
      animSelect.value = 'fade';
      animSelect.dispatchEvent(new Event('change', { bubbles: true }));
      expect(document.activeElement).not.toBe(animSelect);

      // Mobile fullscreen with toggleChrome tap zone -> no floating exit button.
      const fsBtn = host.querySelector('[data-testid="reader-fullscreen-btn"]') as HTMLButtonElement;
      fsBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(isFullscreen).toBe(true);
      expect(host.querySelector('[data-testid="exit-fullscreen-btn"]')).toBeNull();

      // If no tap zone handles fullscreen, fallback exit button is rendered.
      saveReaderSettings({
        ...loadReaderSettings(),
        tapZones: { ...DEFAULT_TAP_ZONES, middleCenter: 'none' },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('[data-testid="exit-fullscreen-btn"]')).not.toBeNull();
    } finally {
      render(null, host);
      host.remove();
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
    }
  });

  it('tracks multi-page footnote scroll progress and traps arrow/escape keys inside FootnoteOverlay', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onClose = vi.fn();
    const outerKey = vi.fn();
    window.addEventListener('keydown', outerKey);

    try {
      render(
        h(FootnoteOverlay, {
          footnote: {
            id: 'n1',
            record: { pathHash: 'b1', noteId: 'n1', title: 'Note 1', html: '<p>Long note...</p>' },
          },
          onClose,
        }),
        host
      );

      const body = host.querySelector('[data-testid="footnote-modal-body"]') as HTMLElement;
      Object.defineProperty(body, 'clientHeight', { value: 200, configurable: true });
      Object.defineProperty(body, 'scrollHeight', { value: 600, configurable: true });

      body.scrollTop = 0;
      body.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="footnote-scroll-counter"]')?.textContent).toBe('1/3 (0%)');

      // ArrowDown scrolls the footnote body and does NOT leak to window keydown listeners.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(body.scrollTop).toBe(48);
      expect(outerKey).not.toHaveBeenCalled();

      body.scrollTop = 200;
      body.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="footnote-scroll-counter"]')?.textContent).toBe('2/3 (50%)');

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', outerKey);
      render(null, host);
      host.remove();
    }
  });

  it('opens and closes fullscreen cover lightbox in BookPropertiesModal', async () => {
    const meta = makeMeta({ pathHash: 'cover-book', coverAssetId: 'cover.png' });
    await putAssetsBatch([
      {
        pathHash: meta.pathHash,
        assetId: 'cover.png',
        mimeType: 'image/png',
        blob: new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
      },
    ]);

    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:mock-cover';
    URL.revokeObjectURL = () => {};

    const host = document.createElement('div');
    document.body.appendChild(host);
    const onClose = vi.fn();

    try {
      render(
        h(BookPropertiesModal, { book: meta, onTogglePin: () => {}, onClose }),
        host
      );
      await new Promise((r) => setTimeout(r, 30));

      const coverBtn = host.querySelector('[data-testid="properties-cover-btn"]') as HTMLButtonElement;
      expect(coverBtn).not.toBeNull();
      coverBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="cover-lightbox"]')).not.toBeNull();

      // First Escape closes lightbox without closing Book Properties modal.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="cover-lightbox"]')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      // Second Escape closes Book Properties modal.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      render(null, host);
      host.remove();
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
    }
  });

  it('clamps mobile scroll-linked header offset proportionally and updates --mobile-chrome-offset on scroll', async () => {
    // Pure clamping checks
    expect(computeNextHeaderOffset(0, 30, 80, 30)).toBe(30);
    expect(computeNextHeaderOffset(30, 70, 80, 100)).toBe(80);
    expect(computeNextHeaderOffset(80, -25, 80, 75)).toBe(55);
    expect(computeNextHeaderOffset(55, -90, 80, 10)).toBe(0);
    expect(computeNextHeaderOffset(60, 10, 80, 0)).toBe(0);

    // Live mobile Chapter Scroll integration
    const meta = makeMeta({ pathHash: 'scroll-chrome-book', chapterCount: 1, chapterWeights: [1200] });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Scroll Chrome',
        html: '<p data-block="0">Paragraph 0</p>',
        charCount: 120,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    saveReaderSettings({ ...loadReaderSettings(), readingMode: 'chapter-scroll' });

    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        const testId = (this as HTMLElement).getAttribute?.('data-testid');
        if (testId === 'reader-action-bar') return 44;
        if (testId === 'reader-compact-header') return 26;
        return 0;
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);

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
      await new Promise((r) => setTimeout(r, 40));

      const shell = host.querySelector('[data-testid="reader-view"]') as HTMLElement;
      expect(shell.classList.contains('reader-shell-collapsible')).toBe(true);
      expect(shell.style.getPropertyValue('--mobile-chrome-h')).toBe('76px');

      const scroller = host.querySelector('[data-testid="chapter-scroll-reader"]') as HTMLElement;
      scroller.scrollTop = 40;
      scroller.dispatchEvent(new Event('scroll'));
      expect(shell.style.getPropertyValue('--mobile-chrome-offset')).toBe('40px');

      scroller.scrollTop = 120;
      scroller.dispatchEvent(new Event('scroll'));
      expect(shell.style.getPropertyValue('--mobile-chrome-offset')).toBe('76px');

      scroller.scrollTop = 90;
      scroller.dispatchEvent(new Event('scroll'));
      expect(shell.style.getPropertyValue('--mobile-chrome-offset')).toBe('46px');
    } finally {
      render(null, host);
      host.remove();
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
      if (origOffsetH) {
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetH);
      }
    }
  });

  it('clamps desktop column width to live viewport width (up to 2560px+) and disables slider when Auto is checked', async () => {
    expect(clampColumnWidthPx(1800, 2560)).toBe(1800);
    expect(clampColumnWidthPx(1800, 1280)).toBe(1280);
    expect(clampColumnWidthPx(200, 1280)).toBe(400);

    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 2560, configurable: true });
    saveReaderSettings({ ...loadReaderSettings(), desktopMaxWidthMode: 'auto' });

    const host = document.createElement('div');
    document.body.appendChild(host);

    try {
      render(h(SettingsView, {}), host);
      await new Promise((r) => setTimeout(r, 20));

      const autoCb = host.querySelector('[data-testid="desktop-width-auto-checkbox"]') as HTMLInputElement;
      const slider = host.querySelector('[data-testid="typography-max-width"]') as HTMLInputElement;
      expect(autoCb.checked).toBe(true);
      expect(slider.disabled).toBe(true);
      expect(slider.max).toBe('2560');

      // Uncheck Auto -> slider enables and allows 1900px on 2560px viewport.
      autoCb.checked = false;
      autoCb.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(slider.disabled).toBe(false);

      slider.value = '1900';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(loadReaderSettings().desktopMaxWidthPx).toBe(1900);

      // Resize viewport narrower -> slider max updates dynamically.
      Object.defineProperty(window, 'innerWidth', { value: 1100, configurable: true });
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 15));
      expect(slider.max).toBe('1100');
    } finally {
      render(null, host);
      host.remove();
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
    }
  });
});
