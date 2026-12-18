import 'fake-indexeddb/auto';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { h, render } from 'preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App, resolveTopbarSwipeTab } from '@/App';
import { resetOverlayHistoryForTests } from '@/router/overlayHistory';
import { LibraryView } from '@/components/LibraryView';
import { BookPropertiesModal } from '@/components/reader/BookPropertiesModal';
import { ChapterScrollView } from '@/components/reader/ChapterScrollView';
import { ContinuousScrollView } from '@/components/reader/ContinuousScrollView';
import { FootnoteOverlay } from '@/components/reader/FootnoteOverlay';
import { PaginatedView } from '@/components/reader/PaginatedView';
import { JumpToModal } from '@/components/reader/JumpToModal';
import { ChapterTickProgressBar } from '@/components/reader/ReaderBars';
import * as chapterLoader from './chapterLoader';
import { ReaderView, resolveDesktopExitFullscreenCompact } from '@/components/reader/ReaderView';
import { TocModal } from '@/components/reader/TocModal';
import { SettingsView } from '@/components/SettingsView';
import { ingestFromOpfs } from '@/parsers/ingestService';
import { clearPdfPasswords, recallPdfPassword, rememberPdfPassword } from '@/parsers/pdfPassword';
import { getPlatform } from '@/platform';
import { ConnectionStore, setConnectionStoreForTests } from '@/storage/connectionStore';
import type { BookSourceProvider } from '@/storage/providers';
import {
  applyRemoteSyncedSettings,
  clampCharsPerPage,
  clearFolioDBDataForTests,
  DEFAULT_TAP_ZONES,
  getBookMetadata,
  getBookState,
  getConnectionStore,
  IndexedDBFallbackFileStore,
  listCustomAssets,
  loadDeviceSettings,
  loadReaderSettings,
  loadSyncedSettings,
  putAssetsBatch,
  putBookMetadata,
  putBookState,
  putChaptersBatch,
  putCustomAsset,
  putFootnotesBatch,
  resetFolioDBForTests,
  resetSettingsMemoryFallbackForTests,
  saveReaderSettings,
} from '@/storage';
import { resolveStateConflict } from '@/sync';
import type { BookMetadata, BookStateRecord, ChapterRecord, ReadingAnchor } from '@/types/book';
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
import {
  clampColumnWidthPx,
  computeNextHeaderOffset,
  getDocumentScrollY,
  setDocumentScrollY,
} from './scrollChrome';
import { getVisibleReadingRect, resolveTapZoneFromPoint } from './tapZones';
import { LONG_PRESS_DURATION_MS, selectWordAtPoint } from './useTouchLongPressSelection';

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

async function waitForReaderLoaded(container: HTMLElement): Promise<void> {
  await vi.waitFor(
    () => {
      // Chapter prose only renders once book + chapter have loaded from IDB
      // (the compact header is absent in fullscreen by default, so it cannot
      // serve as the load marker there).
      expect(container.querySelector('.reader-prose')).not.toBeNull();
    },
    { timeout: 5000, interval: 10 }
  );
}

describe('reader metrics, anchoring, search & settings', () => {
  beforeEach(async () => {
    await new Promise((r) => setTimeout(r, 0));
    await clearFolioDBDataForTests();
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
    const metrics = buildChapterMetrics(meta, undefined, 1500);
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

  it('accepts the two-decimal percent generated by a jump to physical page 11 of 226', async () => {
    const host = document.body.appendChild(document.createElement('div'));
    const metrics = buildChapterMetrics(makeMeta({ format: 'djvu', chapterCount: 226 }));
    const jump = vi.fn();
    try {
      render(
        h(JumpToModal, {
          metrics,
          currentPercent: 0,
          onJumpToPercent: jump,
          onJumpToPage: vi.fn(),
          onClose: vi.fn(),
        }),
        host
      );
      const page = host.querySelector<HTMLInputElement>('[data-testid="jump-page-input"]')!;
      page.value = '11';
      page.dispatchEvent(new Event('input', { bubbles: true }));
      const percent = host.querySelector<HTMLInputElement>('[data-testid="jump-percent-input"]')!;
      await vi.waitFor(() => expect(percent.value).toBe('4.44'));
      expect(percent.checkValidity()).toBe(true);
      percent.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      expect(jump).toHaveBeenCalledWith(4.44);
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it('navigates plain text by book progress and keeps bookmarks available without a TOC', async () => {
    const book = makeMeta({
      format: 'txt',
      fileName: 'book.txt',
      title: 'Plain text',
      chapterCount: 2,
      chapterIds: ['txt-0', 'txt-1'],
      chapterWeights: [12, 12],
      totalChars: 24,
    });
    await putBookMetadata(book);
    await putChaptersBatch(
      ['line1\n\nline2', '123456needle'].map((text, chapterIndex) => ({
        pathHash: book.pathHash,
        chapterIndex,
        chapterId: book.chapterIds![chapterIndex]!,
        title: '',
        html: `<div class="txt-block" data-block="0">${text}</div>`,
        charCount: text.length,
        cumulativeCharOffset: chapterIndex * 12,
        blockCount: 1,
      }))
    );
    saveReaderSettings({ ...loadReaderSettings(), readingMode: 'chapter-scroll' });
    const host = document.body.appendChild(document.createElement('div'));
    const button = (testId: string) =>
      host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
    try {
      render(
        h(ReaderView, {
          pathHash: book.pathHash,
          themeMode: 'light',
          onCycleTheme: () => {},
          isFullscreen: false,
          onFullscreenChange: () => {},
        }),
        host
      );
      await waitForReaderLoaded(host);
      expect(host.querySelector('.txt-block')?.textContent).toBe('line1\n\nline2');
      expect(host.querySelector('.reader-progress-tick')).toBeNull();
      expect(button('toggle-toc-btn')).toBeNull();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', cancelable: true }));

      button('scroll-next-chapter-btn').click();
      await vi.waitFor(() =>
        expect(host.querySelector('.txt-block')?.textContent).toBe('123456needle')
      );
      expect(host.querySelector('[data-testid="toc-panel"]')).toBeNull();
      expect(button('scroll-prev-chapter-btn').textContent).not.toContain('Chapter');
      button('scroll-prev-chapter-btn').click();
      await vi.waitFor(() =>
        expect(host.querySelector('.txt-block')?.textContent).toBe('line1\n\nline2')
      );

      button('status-progress-btn').click();
      const input = await vi.waitFor(() => {
        const found = host.querySelector<HTMLInputElement>('[data-testid="jump-percent-input"]');
        expect(found).not.toBeNull();
        return found!;
      });
      input.value = '75';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await vi.waitFor(() =>
        expect(host.querySelector<HTMLInputElement>('[data-testid="jump-slider"]')?.value).toBe(
          '75'
        )
      );
      button('jump-apply-btn').form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      );
      await vi.waitFor(() =>
        expect(host.querySelector('.txt-block')?.textContent).toBe('123456needle')
      );
      await vi.waitFor(() => expect(button('status-progress-btn').textContent).toContain('75.00%'));
      await vi.waitFor(
        async () => {
          expect((await getBookState(book.pathHash))?.anchor?.charOffset).toBe(6);
        },
        { timeout: 300 }
      );

      button('reader-bookmark-btn').click();
      await vi.waitFor(async () => {
        expect((await getBookState(book.pathHash))?.bookmarks?.[0]?.anchor.charOffset).toBe(6);
      });
      button('reader-menu-btn').click();
      await vi.waitFor(() => expect(button('reader-bookmarks-btn')).not.toBeNull());
      button('reader-bookmarks-btn').click();
      await vi.waitFor(() => {
        const panel = host.querySelector('[data-testid="bookmarks-panel"]');
        expect(panel?.querySelector('.bookmark-row')?.textContent).toContain('Plain text');
        expect(panel?.querySelector('[role="tablist"]')).toBeNull();
      });

      const matches = await searchBook({
        book,
        metrics: buildChapterMetrics(book),
        query: 'needle',
        fromBeginning: true,
        currentChapterIndex: 0,
      });
      expect(matches).toMatchObject([{ chapterIndex: 1, charOffset: 6, globalPercent: 75 }]);
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it.each(['fb2', 'epub', 'doc', 'rtf', 'docx'] as const)(
    'distinguishes fallback TOC entries from actual headings in %s',
    async (format) => {
      const chapterId = format === 'fb2' ? 'intro' : 'body.xhtml';
      const book = makeMeta({
        format,
        chapterCount: 1,
        chapterIds: [chapterId],
        chapterWeights: [4],
        toc: [
          {
            id: chapterId,
            title: 'Body',
            chapterIndex: 0,
            anchorId: format === 'epub' ? undefined : chapterId,
            children: [],
          },
        ],
      });
      await putBookMetadata(book);
      await putChaptersBatch([
        {
          pathHash: book.pathHash,
          chapterIndex: 0,
          chapterId,
          title: 'Body',
          html: '<p data-block="0">Body</p>',
          charCount: 4,
          cumulativeCharOffset: 0,
          blockCount: 1,
        },
      ]);
      saveReaderSettings({ ...loadReaderSettings(), readingMode: 'chapter-scroll' });
      const host = document.body.appendChild(document.createElement('div'));
      try {
        render(
          h(ReaderView, {
            pathHash: book.pathHash,
            themeMode: 'light',
            onCycleTheme: () => {},
            isFullscreen: false,
            onFullscreenChange: () => {},
          }),
          host
        );
        await waitForReaderLoaded(host);
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', cancelable: true }));
        if (format === 'fb2' || format === 'epub') {
          expect(host.querySelector('[data-testid="toggle-toc-btn"]')).toBeNull();
        } else {
          await vi.waitFor(() =>
            expect(host.querySelector('.toc-item-btn')?.textContent).toContain('Body')
          );
        }
      } finally {
        render(null, host);
        host.remove();
      }
    }
  );

  it('searches TXT across segment boundaries with chapter-local anchor offsets', async () => {
    const segments = ['İXNE', 'ED', 'LE needle'];
    const book = makeMeta({
      format: 'txt',
      chapterIds: ['txt-0', 'txt-1', 'txt-2'],
      chapterWeights: segments.map((text) => text.length),
      totalChars: 15,
    });
    await putBookMetadata(book);
    let cumulativeCharOffset = 0;
    await putChaptersBatch(
      segments.map((text, chapterIndex) => {
        const record = {
          pathHash: book.pathHash,
          chapterIndex,
          chapterId: book.chapterIds![chapterIndex]!,
          title: '',
          html: `<div class="txt-block" data-block="0">${text}</div>`,
          charCount: text.length,
          cumulativeCharOffset,
          blockCount: 1,
        };
        cumulativeCharOffset += text.length;
        return record;
      })
    );
    const options = {
      book,
      metrics: buildChapterMetrics(book),
      query: 'needle',
      fromBeginning: false,
      currentChapterIndex: 1,
    };
    expect(await searchBook(options)).toMatchObject([
      { chapterIndex: 2, charOffset: 3, matchText: 'needle' },
      {
        chapterIndex: 0,
        charOffset: 2,
        matchText: 'NEEDLE',
        contextBefore: 'İX',
        contextAfter: 'NE',
      },
    ]);
    expect(await searchBook({ ...options, query: 'needleİX' })).toEqual([]);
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

  it('persists tap grid defaults (bottomCenter -> toggleChrome) and overrides in ReaderSettings', () => {
    const defaults = loadReaderSettings();
    expect(defaults.readingMode).toBe('paginated');
    expect(defaults.tapZones).toEqual(DEFAULT_TAP_ZONES);
    expect(defaults.tapZones.bottomCenter).toBe('toggleChrome');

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
      new TextReader(
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Alpha starlight beacon.</p></body></html>'
      )
    );
    await writer.add(
      'c1.xhtml',
      new TextReader(
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Beta starlight horizon.</p></body></html>'
      )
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

    const origInnerHeight = window.innerHeight;
    const origScrollTo = window.scrollTo;
    const origDocScrollH = Object.getOwnPropertyDescriptor(
      document.documentElement,
      'scrollHeight'
    );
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
        const y = chOffset + idx * 300 + 20 - scrollY;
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
      const el =
        start.nodeType === Node.ELEMENT_NODE ? (start as HTMLElement) : start.parentElement;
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
      document.documentElement.scrollTop = 0;
      window.scrollTo = origScrollTo;
      Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true });
      if (origDocScrollH) {
        Object.defineProperty(document.documentElement, 'scrollHeight', origDocScrollH);
      }
      HTMLElement.prototype.getBoundingClientRect = origGetBCR;
      HTMLElement.prototype.getClientRects = origGetClientRects;
      Range.prototype.getBoundingClientRect = origRangeBCR;
    }
  });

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
      if (this.classList.contains('paginated-prose')) {
        return new DOMRect(0, 0, 2344, 600);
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
      stage.dispatchEvent(
        new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true })
      );
      nowMs += 80;
      stage.dispatchEvent(
        new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true })
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(getTx()).toContain('translate3d(-792px');

      // After cooldown (>= 280ms), wheel down turns to page 3 (-1584px).
      nowMs += 300;
      stage.dispatchEvent(
        new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true })
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(getTx()).toContain('translate3d(-1584px');

      // Wheel up turns back 1 page (-792px).
      nowMs += 300;
      stage.dispatchEvent(
        new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true })
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(getTx()).toContain('translate3d(-792px');

      // Double-click (detail >= 2) on desktop left/right 30% click zones suppresses accidental word selection;
      // single click-drag and center double-click still remain selectable.
      const rightDoubleDown = new MouseEvent('mousedown', {
        clientX: 700,
        clientY: 200,
        button: 0,
        detail: 2,
        bubbles: true,
        cancelable: true,
      });
      stage.dispatchEvent(rightDoubleDown);
      expect(rightDoubleDown.defaultPrevented).toBe(true);

      const leftSingleDown = new MouseEvent('mousedown', {
        clientX: 100,
        clientY: 200,
        button: 0,
        detail: 1,
        bubbles: true,
        cancelable: true,
      });
      stage.dispatchEvent(leftSingleDown);
      expect(leftSingleDown.defaultPrevented).toBe(false);

      const centerDoubleDown = new MouseEvent('mousedown', {
        clientX: 380,
        clientY: 200,
        button: 0,
        detail: 2,
        bubbles: true,
        cancelable: true,
      });
      stage.dispatchEvent(centerDoubleDown);
      expect(centerDoubleDown.defaultPrevented).toBe(false);

      // Middle 40% click (clientX = 380 of 760) does NOT turn page.
      stage.dispatchEvent(
        new MouseEvent('click', { clientX: 380, clientY: 200, button: 0, bubbles: true })
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(getTx()).toContain('translate3d(-792px');

      // Left 30% click (clientX = 100) turns to previous page (0px).
      stage.dispatchEvent(
        new MouseEvent('click', { clientX: 100, clientY: 200, button: 0, bubbles: true })
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(getTx()).toContain('translate3d(-0px');

      // Right 30% click (clientX = 700) turns to next page (-792px).
      stage.dispatchEvent(
        new MouseEvent('click', { clientX: 700, clientY: 200, button: 0, bubbles: true })
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(getTx()).toContain('translate3d(-792px');

      // Clicking a footnote link opens footnote instead of turning page.
      const fnLink = host.querySelector('a[data-footnote="n1"]') as HTMLElement;
      fnLink.dispatchEvent(
        new MouseEvent('click', { clientX: 700, clientY: 200, button: 0, bubbles: true })
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(onOpenFootnote).toHaveBeenCalledWith('n1');
      expect(getTx()).toContain('translate3d(-792px');

      // Clicking a regular link in right 30% does NOT turn page.
      const extLink = host.querySelector('a[href="https://example.com"]') as HTMLElement;
      extLink.dispatchEvent(
        new MouseEvent('click', { clientX: 700, clientY: 200, button: 0, bubbles: true })
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(getTx()).toContain('translate3d(-792px');

      // Active text selection ignores left/right 30% clicks.
      const selSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
        isCollapsed: false,
        toString: () => 'Selected phrase',
      } as unknown as Selection);
      stage.dispatchEvent(
        new MouseEvent('click', { clientX: 100, clientY: 200, button: 0, bubbles: true })
      );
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
    const meta = makeMeta({
      pathHash: 'polish-reader-book',
      chapterCount: 1,
      chapterWeights: [1200],
    });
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
      await waitForReaderLoaded(host);

      // Bottom-bar theme button blurs after interaction
      const themeBtn = host.querySelector(
        '[data-testid="reader-theme-cycle-btn"]'
      ) as HTMLButtonElement;
      themeBtn.focus();
      expect(document.activeElement).toBe(themeBtn);
      themeBtn.click();
      expect(document.activeElement).not.toBe(themeBtn);

      // Open side drawer to verify animation select blur & mobile fullscreen toggle
      (host.querySelector('[data-testid="reader-menu-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 15));

      const animSelect = host.querySelector(
        '[data-testid="page-animation-select"]'
      ) as HTMLSelectElement;
      animSelect.focus();
      expect(document.activeElement).toBe(animSelect);
      animSelect.value = 'fade';
      animSelect.dispatchEvent(new Event('change', { bubbles: true }));
      expect(document.activeElement).not.toBe(animSelect);

      // On mobile with toggleChrome tap zone active, bottom-bar Fullscreen button is omitted.
      expect(host.querySelector('[data-testid="reader-fullscreen-btn"]')).toBeNull();

      // Disabling fullscreen tap zone restores bottom-bar Fullscreen button and fallback exit button.
      saveReaderSettings({
        ...loadReaderSettings(),
        tapZones: { ...DEFAULT_TAP_ZONES, middleCenter: 'none', bottomCenter: 'none' },
      });
      await new Promise((r) => setTimeout(r, 20));
      const fsBtn = host.querySelector(
        '[data-testid="reader-fullscreen-btn"]'
      ) as HTMLButtonElement;
      expect(fsBtn).not.toBeNull();
      fsBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(isFullscreen).toBe(true);
      expect(host.querySelector('[data-testid="exit-fullscreen-btn"]')).not.toBeNull();

      // Re-enabling toggleChrome tap zone while fullscreen hides floating exit pill cleanly.
      saveReaderSettings({
        ...loadReaderSettings(),
        tapZones: { ...DEFAULT_TAP_ZONES, middleCenter: 'toggleChrome' },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('[data-testid="exit-fullscreen-btn"]')).toBeNull();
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

      // Escape must work in the first frame, before passive effects run.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(onClose).toHaveBeenCalledTimes(1);
      onClose.mockClear();
      const body = host.querySelector('[data-testid="footnote-modal-body"]') as HTMLElement;
      Object.defineProperty(body, 'clientHeight', { value: 200, configurable: true });
      Object.defineProperty(body, 'scrollHeight', { value: 600, configurable: true });

      body.scrollTop = 0;
      body.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="footnote-scroll-counter"]')?.textContent).toBe(
        '1/3 (0%)'
      );

      // ArrowDown scrolls the footnote body and does NOT leak to window keydown listeners.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(body.scrollTop).toBe(48);
      expect(outerKey).not.toHaveBeenCalled();

      body.scrollTop = 200;
      body.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="footnote-scroll-counter"]')?.textContent).toBe(
        '2/3 (50%)'
      );

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', outerKey);
      render(null, host);
      host.remove();
    }
  });

  it('shows the saved WebDAV address and archive member instead of the cache key', () => {
    const book = makeMeta({
      sourceId: 'webdav:default',
      sourceUri: 'reader~nas.example@webdav:/Series/Book.fb2.zip',
      relativePath: 'cloud/webdav:default/Series/Book.fb2.zip::Book.fb2',
      archiveInnerPath: 'Book.fb2',
    });
    const host = document.createElement('div');
    try {
      render(h(BookPropertiesModal, { book, onTogglePin: vi.fn(), onClose: vi.fn() }), host);
      expect(host.querySelector('[data-testid="properties-file-path"]')?.textContent).toBe(
        'WebDAV · reader@nas.example · /Series/Book.fb2.zip::Book.fb2'
      );
    } finally {
      render(null, host);
    }
  });

  it('shows the saved PDF password in book properties and forgets it on request', async () => {
    clearPdfPasswords();
    const book = makeMeta({ format: 'pdf', pathHash: 'locked-pdf', fileName: 'locked.pdf' });
    const host = document.createElement('div');
    try {
      render(h(BookPropertiesModal, { book, onTogglePin: vi.fn(), onClose: vi.fn() }), host);
      expect(host.querySelector('[data-testid="properties-pdf-password"]')).toBeNull();

      rememberPdfPassword(book.pathHash, 'open-sesame');
      render(null, host);
      render(h(BookPropertiesModal, { book, onTogglePin: vi.fn(), onClose: vi.fn() }), host);
      const input = host.querySelector<HTMLInputElement>('[data-testid="properties-pdf-password"]');
      expect(input).not.toBeNull();
      expect(input!.value).toBe('open-sesame');

      host
        .querySelector<HTMLButtonElement>('[data-testid="properties-pdf-password-forget"]')!
        .click();
      await new Promise((r) => setTimeout(r, 15));
      expect(recallPdfPassword(book.pathHash)).toBeUndefined();
      expect(host.querySelector('[data-testid="properties-pdf-password"]')).toBeNull();
    } finally {
      render(null, host);
      clearPdfPasswords();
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
      render(h(BookPropertiesModal, { book: meta, onTogglePin: () => {}, onClose }), host);
      await new Promise((r) => setTimeout(r, 30));

      const coverBtn = host.querySelector(
        '[data-testid="properties-cover-btn"]'
      ) as HTMLButtonElement;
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
    const meta = makeMeta({
      pathHash: 'scroll-chrome-book',
      chapterCount: 1,
      chapterWeights: [1200],
    });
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
        const el = this as HTMLElement;
        if (el.classList?.contains('reader-bottom-chrome')) return 76;
        const testId = el.getAttribute?.('data-testid');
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
      await vi.waitFor(
        () => {
          const shell = host.querySelector('[data-testid="reader-view"]') as HTMLElement | null;
          expect(shell).not.toBeNull();
          expect(shell!.classList.contains('reader-shell-collapsible')).toBe(true);
          expect(shell!.classList.contains('reader-shell-document-scroll')).toBe(true);
          expect(shell!.style.getPropertyValue('--mobile-bottom-h')).toBe('76px');
          // The window-scroll listener lives in ChapterScrollView: dispatching
          // scroll before it mounts would be missed (flaky under load).
          expect(host.querySelector('[data-testid="chapter-scroll-reader"]')).not.toBeNull();
        },
        { timeout: 5000, interval: 10 }
      );
      const shell = host.querySelector('[data-testid="reader-view"]') as HTMLElement;

      document.documentElement.scrollTop = 40;
      window.dispatchEvent(new Event('scroll'));
      expect(shell.style.getPropertyValue('--mobile-bottom-offset')).toBe('40px');

      document.documentElement.scrollTop = 120;
      window.dispatchEvent(new Event('scroll'));
      expect(shell.style.getPropertyValue('--mobile-bottom-offset')).toBe('76px');

      document.documentElement.scrollTop = 90;
      window.dispatchEvent(new Event('scroll'));
      expect(shell.style.getPropertyValue('--mobile-bottom-offset')).toBe('46px');
    } finally {
      document.documentElement.scrollTop = 0;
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

      const settingsView = host.querySelector('[data-testid="settings-view"]') as HTMLElement;
      expect(settingsView.querySelector('[data-testid="general-section"]')).not.toBeNull();
      expect(settingsView.querySelector('[data-testid="settings-lang-select"]')).not.toBeNull();
      expect(settingsView.querySelector('[data-testid="typography-section"]')).not.toBeNull();
      expect(settingsView.querySelector('[data-testid="theme-profiles-section"]')).not.toBeNull();
      expect(settingsView.querySelector('[data-testid="device-settings-section"]')).not.toBeNull();
      expect(settingsView.querySelector('[data-testid="custom-assets-section"]')).not.toBeNull();
      expect(settingsView.querySelector('[data-testid="tap-grid-config"]')).not.toBeNull();

      const autoCb = host.querySelector(
        '[data-testid="desktop-width-auto-checkbox"]'
      ) as HTMLInputElement;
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

  it('supports synced configurable charsPerPage (default 1024) for virtual pages and TOC stats', async () => {
    expect(loadReaderSettings().charsPerPage).toBe(1024);

    const meta = makeMeta(); // weights [1500, 3000, 1500], total 6000
    const defaultMetrics = buildChapterMetrics(meta);
    expect(defaultMetrics.charsPerPage).toBe(1024);
    expect(defaultMetrics.totalVirtualPages).toBe(Math.ceil(6000 / 1024));

    const denseMetrics = buildChapterMetrics(meta, undefined, 2048);
    expect(denseMetrics.totalVirtualPages).toBe(3);
    expect(getChapterTocStats(denseMetrics, 1)).toEqual({
      startPercent: 25,
      startPage: 1,
      pageLength: 1,
    });

    const sparseMetrics = buildChapterMetrics(meta, undefined, 512);
    expect(sparseMetrics.totalVirtualPages).toBe(12);
    expect(getChapterTocStats(sparseMetrics, 1)).toEqual({
      startPercent: 25,
      startPage: 3,
      pageLength: 6,
    });

    expect(clampCharsPerPage(100)).toBe(256);
    expect(clampCharsPerPage(12000)).toBe(8192);
    expect(
      applyRemoteSyncedSettings({ ...loadReaderSettings(), charsPerPage: 100 }).charsPerPage
    ).toBe(256);

    const synced = applyRemoteSyncedSettings({
      ...loadReaderSettings(),
      charsPerPage: 2048,
    });
    expect(synced.charsPerPage).toBe(2048);

    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      render(h(SettingsView, {}), host);
      await new Promise((r) => setTimeout(r, 20));
      const versionBadge = host.querySelector('[data-testid="settings-app-version"]');
      expect(versionBadge).not.toBeNull();
      expect(versionBadge?.textContent).toMatch(/^Folio Reader v\d+\.\d+\.\d+$/);
      const spinInput = host.querySelector(
        '[data-testid="settings-chars-per-page"]'
      ) as HTMLInputElement;
      const decBtn = host.querySelector(
        '[data-testid="settings-chars-per-page-dec"]'
      ) as HTMLButtonElement;
      const incBtn = host.querySelector(
        '[data-testid="settings-chars-per-page-inc"]'
      ) as HTMLButtonElement;
      expect(spinInput).not.toBeNull();
      expect(spinInput.type).toBe('number');
      expect(spinInput.inputMode).toBe('numeric');
      expect(spinInput.min).toBe('256');
      expect(spinInput.max).toBe('8192');
      expect(spinInput.step).toBe('64');

      // Stepper buttons adjust by 64
      incBtn.click();
      await vi.waitFor(() => expect(loadReaderSettings().charsPerPage).toBe(2112));

      decBtn.click();
      await vi.waitFor(() => expect(loadReaderSettings().charsPerPage).toBe(2048));

      // Direct integer input
      spinInput.value = '1500';
      spinInput.dispatchEvent(new Event('input', { bubbles: true }));
      await vi.waitFor(() => expect(loadReaderSettings().charsPerPage).toBe(1500));

      // Out-of-range values clamp cleanly on blur/change
      spinInput.value = '100';
      spinInput.dispatchEvent(new Event('blur', { bubbles: true }));
      await vi.waitFor(() => {
        expect(loadReaderSettings().charsPerPage).toBe(256);
        expect(spinInput.value).toBe('256');
      });

      spinInput.value = '20000';
      spinInput.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => {
        expect(loadReaderSettings().charsPerPage).toBe(8192);
        expect(spinInput.value).toBe('8192');
      });
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it('handles 9-zone tap grid in mobile scroll modes, ignores drags/controls, and scrolls 90% viewport on turns', async () => {
    const meta = makeMeta({
      pathHash: 'scroll-tap-book',
      chapterCount: 2,
      chapterWeights: [1024, 1024],
    });
    const chapters: ChapterRecord[] = [
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Chapter 0',
        html: '<p data-block="0">Word <a href="#fn1" data-footnote="fn1">[1]</a> text.</p>',
        charCount: 1024,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
      {
        pathHash: meta.pathHash,
        chapterIndex: 1,
        chapterId: 'ch-1',
        title: 'Chapter 1',
        html: '<p data-block="0">Second chapter text.</p>',
        charCount: 1024,
        cumulativeCharOffset: 1024,
        blockCount: 1,
      },
    ];
    await putBookMetadata(meta);
    await putChaptersBatch(chapters);

    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    const origScrollBy = window.scrollBy;
    const origDocScrollH = Object.getOwnPropertyDescriptor(
      document.documentElement,
      'scrollHeight'
    );
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
    Object.defineProperty(document.documentElement, 'scrollHeight', {
      value: 2000,
      configurable: true,
    });
    document.documentElement.scrollTop = 0;
    const metrics = buildChapterMetrics(meta, chapters, 1024);

    // 1) ChapterScrollView tap zones + turnRequest
    const host1 = document.createElement('div');
    document.body.appendChild(host1);
    const onTapZone1 = vi.fn();
    const onOpenFootnote1 = vi.fn();
    const onReqChapter = vi.fn();
    const scrollBySpy = vi.fn();
    window.scrollBy = scrollBySpy as unknown as typeof window.scrollBy;

    try {
      const renderChapterScroll = (
        turnReq: { direction: 'prev' | 'next'; seq: number } | null,
        anim: 'slide' | 'none' = 'slide'
      ) =>
        render(
          h(ChapterScrollView, {
            book: meta,
            chapter: chapters[0]!,
            metrics,
            fontSize: 18,
            animation: anim,
            enableTapZones: true,
            initialTarget: { kind: 'start', chapterIndex: 0, revision: 1 },
            turnRequest: turnReq,
            onRequestChapter: onReqChapter,
            onLocationChange: () => {},
            onOpenFootnote: onOpenFootnote1,
            onTapZone: onTapZone1,
          }),
          host1
        );

      renderChapterScroll(null);
      await new Promise((r) => setTimeout(r, 20));

      const scroller1 = host1.querySelector('[data-testid="chapter-scroll-reader"]') as HTMLElement;
      scroller1.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 300, height: 600, right: 300, bottom: 600 }) as DOMRect;

      // Right-middle tap -> middleRight
      scroller1.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0, clientX: 250, clientY: 300 })
      );
      expect(onTapZone1).toHaveBeenLastCalledWith('middleRight');

      // Center tap -> middleCenter
      scroller1.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0, clientX: 150, clientY: 300 })
      );
      expect(onTapZone1).toHaveBeenLastCalledWith('middleCenter');

      // Footnote link wins over tap zone
      const fnLink = host1.querySelector('a[data-footnote="fn1"]') as HTMLElement;
      fnLink.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0, clientX: 250, clientY: 300 })
      );
      expect(onOpenFootnote1).toHaveBeenCalledWith('fn1');
      expect(onTapZone1).toHaveBeenCalledTimes(2);

      // Next chapter button wins over tap zone
      const nextBtn = host1.querySelector(
        '[data-testid="scroll-next-chapter-btn"]'
      ) as HTMLButtonElement;
      nextBtn.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0, clientX: 250, clientY: 300 })
      );
      expect(onReqChapter).toHaveBeenCalledWith(1, false);
      expect(onTapZone1).toHaveBeenCalledTimes(2);

      // Non-empty text selection suppresses tap zone
      const origGetSelection = window.getSelection;
      window.getSelection = (() => ({
        toString: () => 'selected text',
      })) as unknown as typeof window.getSelection;
      scroller1.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0, clientX: 250, clientY: 300 })
      );
      window.getSelection = origGetSelection;
      expect(onTapZone1).toHaveBeenCalledTimes(2);

      // Touch drag >10px suppresses following click
      const touchDragEvent = (type: string, x: number, y: number) => {
        const ev = new Event(type, { bubbles: true }) as Event & {
          touches: Array<{ clientX: number; clientY: number }>;
        };
        Object.defineProperty(ev, 'touches', {
          value: type === 'touchend' ? [] : [{ clientX: x, clientY: y }],
        });
        return ev;
      };
      scroller1.dispatchEvent(touchDragEvent('touchstart', 250, 300));
      scroller1.dispatchEvent(touchDragEvent('touchmove', 250, 340));
      scroller1.dispatchEvent(touchDragEvent('touchend', 250, 340));
      scroller1.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0, clientX: 250, clientY: 300 })
      );
      expect(onTapZone1).toHaveBeenCalledTimes(2);

      // Scroll turns step ~90% of viewport height (smooth vs instant)
      renderChapterScroll({ direction: 'next', seq: 1 }, 'slide');
      await new Promise((r) => setTimeout(r, 15));
      expect(scrollBySpy).toHaveBeenLastCalledWith({ top: 540, behavior: 'smooth' });
      document.documentElement.scrollTop = 600;
      renderChapterScroll({ direction: 'prev', seq: 2 }, 'none');
      await new Promise((r) => setTimeout(r, 15));
      expect(scrollBySpy).toHaveBeenLastCalledWith({ top: -540, behavior: 'auto' });
    } finally {
      document.documentElement.scrollTop = 0;
      render(null, host1);
      host1.remove();
    }

    // 2) ContinuousScrollView tap zones + turnRequest
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const onTapZone2 = vi.fn();
    const scrollBySpy2 = vi.fn();
    Object.defineProperty(window, 'innerHeight', { value: 500, configurable: true });
    window.scrollBy = scrollBySpy2 as unknown as typeof window.scrollBy;

    try {
      const renderContinuous = (turnReq: { direction: 'prev' | 'next'; seq: number } | null) =>
        render(
          h(ContinuousScrollView, {
            book: meta,
            initialChapterIndex: 0,
            metrics,
            fontSize: 18,
            animation: 'fade',
            enableTapZones: true,
            initialTarget: { kind: 'start', chapterIndex: 0, revision: 1 },
            turnRequest: turnReq,
            onLocationChange: () => {},
            onOpenFootnote: () => {},
            onTapZone: onTapZone2,
          }),
          host2
        );

      renderContinuous(null);
      await new Promise((r) => setTimeout(r, 30));

      const scroller2 = host2.querySelector(
        '[data-testid="continuous-scroll-reader"]'
      ) as HTMLElement;
      scroller2.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 300, height: 500, right: 300, bottom: 500 }) as DOMRect;

      scroller2.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0, clientX: 40, clientY: 250 })
      );
      expect(onTapZone2).toHaveBeenLastCalledWith('middleLeft');

      renderContinuous({ direction: 'next', seq: 1 });
      await new Promise((r) => setTimeout(r, 15));
      expect(scrollBySpy2).toHaveBeenLastCalledWith({ top: 450, behavior: 'smooth' });
    } finally {
      document.documentElement.scrollTop = 0;
      render(null, host2);
      host2.remove();
      window.scrollBy = origScrollBy;
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true });
      if (origDocScrollH) {
        Object.defineProperty(document.documentElement, 'scrollHeight', origDocScrollH);
      }
    }
  });

  it('hides Exit Fullscreen button on mobile across all modes when toggleChrome tap zone is mapped and shows top-right when unmapped', async () => {
    const meta = makeMeta({
      pathHash: 'fullscreen-pill-book',
      chapterCount: 1,
      chapterWeights: [1024],
    });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Chapter 0',
        html: '<p data-block="0">Body</p>',
        charCount: 100,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });

    const host = document.createElement('div');
    document.body.appendChild(host);

    try {
      // Chapter-scroll on mobile with default tapZones (center = toggleChrome) -> hidden
      saveReaderSettings({
        ...loadReaderSettings(),
        readingMode: 'chapter-scroll',
        enableTapZones: true,
      });
      render(
        h(ReaderView, {
          pathHash: meta.pathHash,
          themeMode: 'light',
          onCycleTheme: () => {},
          isFullscreen: true,
          onFullscreenChange: () => {},
        }),
        host
      );
      await waitForReaderLoaded(host);
      expect(host.querySelector('[data-testid="exit-fullscreen-btn"]')).toBeNull();

      // Continuous-scroll on mobile with default tapZones -> hidden
      render(null, host);
      saveReaderSettings({
        ...loadReaderSettings(),
        readingMode: 'continuous-scroll',
        enableTapZones: true,
      });
      render(
        h(ReaderView, {
          pathHash: meta.pathHash,
          themeMode: 'light',
          onCycleTheme: () => {},
          isFullscreen: true,
          onFullscreenChange: () => {},
        }),
        host
      );
      await waitForReaderLoaded(host);
      expect(host.querySelector('[data-testid="exit-fullscreen-btn"]')).toBeNull();

      // Remove toggleChrome from all tap zones -> shown inside .reader-article-frame right after compact header
      render(null, host);
      saveReaderSettings({
        ...loadReaderSettings(),
        readingMode: 'chapter-scroll',
        tapZones: {
          ...DEFAULT_TAP_ZONES,
          middleCenter: 'nextPage',
          bottomCenter: 'nextPage',
        },
      });
      render(
        h(ReaderView, {
          pathHash: meta.pathHash,
          themeMode: 'light',
          onCycleTheme: () => {},
          isFullscreen: true,
          onFullscreenChange: () => {},
        }),
        host
      );
      await vi.waitFor(() => {
        const btn = host.querySelector('[data-testid="exit-fullscreen-btn"]');
        expect(btn).not.toBeNull();
        expect(btn?.closest('.reader-article-frame .fullscreen-exit-anchor')).not.toBeNull();
      });
      const exitBtn = host.querySelector(
        '[data-testid="exit-fullscreen-btn"]'
      ) as HTMLElement | null;
      expect(exitBtn).not.toBeNull();
    } finally {
      render(null, host);
      host.remove();
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
    }
  });

  it('collapses full App topbar + reader chrome on mobile scroll and hides pointer events when fully retracted', async () => {
    const meta = makeMeta({
      pathHash: 'full-app-chrome-book',
      chapterCount: 1,
      chapterWeights: [1200],
    });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Full Chrome',
        html: '<p data-block="0">Paragraph 0</p>',
        charCount: 120,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const origInnerWidth = window.innerWidth;
    const origHash = window.location.hash;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    saveReaderSettings({ ...loadReaderSettings(), readingMode: 'chapter-scroll' });
    window.location.hash = `#/reader/${meta.pathHash}`;

    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        const el = this as HTMLElement;
        if (el.classList?.contains('reader-bottom-chrome')) return 96;
        const testId = el.getAttribute?.('data-testid');
        if (testId === 'reader-compact-header') return 26;
        return 0;
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);

    try {
      render(h(App, { needRefresh: false }), host);

      const appShell = host.querySelector('.app-shell') as HTMLElement;
      // The document-scroll class only appears once the book metadata has
      // loaded from IndexedDB (isDocumentScroll requires a loaded book), so
      // wait for it instead of a fixed sleep that races on slow CI runners.
      await vi.waitFor(
        () => {
          expect(appShell.classList.contains('app-shell-document-scroll')).toBe(true);
          expect(appShell.classList.contains('app-shell-collapsible')).toBe(true);
          // Same precondition as the scroll-chrome test: the scroll listener
          // is owned by ChapterScrollView, so wait until it has mounted.
          expect(host.querySelector('[data-testid="chapter-scroll-reader"]')).not.toBeNull();
        },
        { timeout: 5000, interval: 20 }
      );
      // Unified bottom app bar is hidden in Reader view; compact header fixed at top (26px) + retractable bottom bar chrome (96px).
      expect(host.querySelector('[data-testid="app-bottom-bar"]')).toBeNull();
      expect(appShell.style.getPropertyValue('--doc-chrome-h')).toBe('26px');
      expect(appShell.style.getPropertyValue('--mobile-bottom-h')).toBe('96px');

      document.documentElement.scrollTop = 60;
      window.dispatchEvent(new Event('scroll'));
      expect(appShell.style.getPropertyValue('--mobile-bottom-offset')).toBe('60px');
      expect(appShell.classList.contains('mobile-chrome-hidden')).toBe(false);

      document.documentElement.scrollTop = 180;
      window.dispatchEvent(new Event('scroll'));
      expect(appShell.style.getPropertyValue('--mobile-bottom-offset')).toBe('96px');
      expect(appShell.classList.contains('mobile-chrome-hidden')).toBe(true);

      document.documentElement.scrollTop = 100;
      window.dispatchEvent(new Event('scroll'));
      expect(appShell.style.getPropertyValue('--mobile-bottom-offset')).toBe('16px');
      expect(appShell.classList.contains('mobile-chrome-hidden')).toBe(false);
    } finally {
      document.documentElement.scrollTop = 0;
      render(null, host);
      host.remove();
      window.location.hash = origHash;
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
      if (origOffsetH) {
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetH);
      }
    }
  });

  it('maps 9-zone tap grid relative to visible reading viewport rect and resets chrome offset on fullscreen exit', async () => {
    // Pure shifted viewport + top chrome inset coordinate mapping
    const scrollerRect = { left: 10, top: 20, width: 300, height: 600 };
    // With 240px visible top chrome overlay, visible text spans y = 260..620 (height 360).
    expect(getVisibleReadingRect(scrollerRect, 240)).toEqual({
      left: 10,
      top: 260,
      width: 300,
      height: 360,
    });
    // Visual center of visible text: y = 260 + 180 = 440 -> middleCenter (NOT bottomCenter)
    expect(resolveTapZoneFromPoint(scrollerRect, 160, 440, 240)).toBe('middleCenter');
    // Tap inside top-chrome region or outside rect -> ignored
    expect(resolveTapZoneFromPoint(scrollerRect, 160, 120, 240)).toBeNull();
    expect(resolveTapZoneFromPoint(scrollerRect, 5, 440, 240)).toBeNull();
    expect(resolveTapZoneFromPoint(scrollerRect, 160, 640, 240)).toBeNull();

    const meta = makeMeta({ pathHash: 'tap-rect-book', chapterCount: 1, chapterWeights: [1200] });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Tap Rect',
        html: '<p data-block="0">Paragraph 0</p>',
        charCount: 120,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    const origHash = window.location.hash;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
    saveReaderSettings({
      ...loadReaderSettings(),
      readingMode: 'chapter-scroll',
      enableTapZones: true,
    });
    window.location.hash = `#/reader/${meta.pathHash}`;
    document.documentElement.scrollTop = 0;

    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        const el = this as HTMLElement;
        if (el.classList?.contains('reader-bottom-chrome')) return 90;
        const testId = el.getAttribute?.('data-testid');
        if (testId === 'reader-compact-header') return 240;
        return 0;
      },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);

    try {
      render(h(App, { needRefresh: false }), host);

      const appShell = host.querySelector('.app-shell') as HTMLElement;
      // The chrome metrics land as soon as the book (and its header/bottom
      // bars) render, which can beat the async chapter load that mounts the
      // scroller — wait for both so slow CI does not query a null scroller.
      await vi.waitFor(
        () => {
          expect(appShell.style.getPropertyValue('--doc-chrome-h')).toBe('240px');
          expect(appShell.style.getPropertyValue('--mobile-bottom-h')).toBe('90px');
          expect(host.querySelector('[data-testid="chapter-scroll-reader"]')).not.toBeNull();
        },
        { timeout: 5000, interval: 10 }
      );

      const scroller = host.querySelector('[data-testid="chapter-scroll-reader"]') as HTMLElement;
      scroller.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 390, height: 600, right: 390, bottom: 600 }) as DOMRect;

      // Visual center of visible text between top (240) and bottom (600 - 90 = 510): y = 240 + 270/2 = 375 -> middleCenter
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0, clientX: 195, clientY: 375 })
      );
      await vi.waitFor(
        () => {
          expect(host.querySelector('.reader-shell-fullscreen')).not.toBeNull();
        },
        { timeout: 5000, interval: 10 }
      );

      // Exit fullscreen via middleCenter tap -> resets bottom offset and reveals bottom bar immediately
      const scrollerFs = host.querySelector('[data-testid="chapter-scroll-reader"]') as HTMLElement;
      scrollerFs.getBoundingClientRect = () =>
        ({ left: 0, top: 40, width: 390, height: 560, right: 390, bottom: 600 }) as DOMRect;
      scrollerFs.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0, clientX: 195, clientY: 420 })
      );
      await vi.waitFor(
        () => {
          expect(host.querySelector('.reader-shell-fullscreen')).toBeNull();
          expect(appShell.style.getPropertyValue('--mobile-bottom-offset')).toBe('0px');
          expect(appShell.classList.contains('mobile-chrome-hidden')).toBe(false);
        },
        { timeout: 5000, interval: 10 }
      );

      // Retract bottom bar via window scroll, enter fullscreen, then exit fullscreen -> offset resets to 0px immediately
      const scroller2 = host.querySelector('[data-testid="chapter-scroll-reader"]') as HTMLElement;
      scroller2.getBoundingClientRect = () =>
        ({ left: 0, top: -260, width: 390, height: 1800, right: 390, bottom: 1540 }) as DOMRect;
      document.documentElement.scrollTop = 260;
      window.dispatchEvent(new Event('scroll'));
      expect(appShell.style.getPropertyValue('--mobile-bottom-offset')).toBe('90px');
      expect(appShell.classList.contains('mobile-chrome-hidden')).toBe(true);

      // Now bottom bar is retracted (bottomInset = 0); visible text is y = 240..600 -> center y = 420
      scroller2.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0, clientX: 195, clientY: 420 })
      );
      await vi.waitFor(
        () => {
          expect(host.querySelector('.reader-shell-fullscreen')).not.toBeNull();
        },
        { timeout: 5000, interval: 10 }
      );

      // Click center to exit fullscreen -> scroll-retracted bottom offset must reset to 0px immediately
      const scrollerFs2 = host.querySelector(
        '[data-testid="chapter-scroll-reader"]'
      ) as HTMLElement;
      scrollerFs2.getBoundingClientRect = () =>
        ({ left: 0, top: -220, width: 390, height: 1800, right: 390, bottom: 1580 }) as DOMRect;
      scrollerFs2.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0, clientX: 195, clientY: 420 })
      );
      await vi.waitFor(
        () => {
          expect(host.querySelector('.reader-shell-fullscreen')).toBeNull();
          expect(appShell.style.getPropertyValue('--mobile-bottom-offset')).toBe('0px');
          expect(appShell.classList.contains('mobile-chrome-hidden')).toBe(false);
        },
        { timeout: 5000, interval: 10 }
      );
    } finally {
      document.documentElement.scrollTop = 0;
      render(null, host);
      host.remove();
      window.location.hash = origHash;
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true });
      if (origOffsetH) {
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetH);
      }
    }
  });

  it('renders bottom bar theme and language icon switchers with accessibility labels and cycles modes cleanly', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      render(h(App, { needRefresh: false }), host);
      await new Promise((r) => setTimeout(r, 30));

      expect(host.querySelector('.topbar')).toBeNull();
      expect(host.querySelector('[data-testid="app-bottom-bar"]')).not.toBeNull();
      const themeBtn = host.querySelector('[data-testid="topbar-theme-btn"]') as HTMLButtonElement;
      const langBtn = host.querySelector('[data-testid="topbar-lang-btn"]') as HTMLButtonElement;
      expect(themeBtn).not.toBeNull();
      expect(langBtn).not.toBeNull();
      expect(themeBtn.querySelector('svg')).not.toBeNull();
      expect(langBtn.querySelector('svg')).not.toBeNull();
      expect(themeBtn.getAttribute('aria-label')).toBeTruthy();
      expect(themeBtn.getAttribute('title')).toBeTruthy();
      expect(langBtn.getAttribute('aria-label')).toBeTruthy();
      expect(langBtn.getAttribute('title')).toBeTruthy();
      expect(themeBtn.querySelector('.bottom-bar-label')?.textContent).toBe('Auto');
      expect(langBtn.querySelector('.bottom-bar-label')?.textContent).toBe('Auto');

      themeBtn.click();
      langBtn.click();
      await new Promise((r) => setTimeout(r, 20));

      expect(loadReaderSettings().themeMode).toBe('light');
      expect(themeBtn.querySelector('.bottom-bar-label')?.textContent).toBe('Light');
      expect(langBtn.querySelector('.bottom-bar-label')?.textContent).toBe('EN');

      // Reset language preference back to English/auto cleanly so subsequent runs stay default
      langBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      langBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      expect(langBtn.querySelector('.bottom-bar-label')?.textContent).toBe('Auto');
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it('syncs native document Fullscreen API in Paginated mode and handles rejections gracefully', async () => {
    const meta = makeMeta({ pathHash: 'native-fs-book', chapterCount: 1, chapterWeights: [1024] });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Chapter 0',
        html: '<p data-block="0">Paginated text</p>',
        charCount: 60,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const origHash = window.location.hash;
    const origReqFs = document.documentElement.requestFullscreen;
    const origExitFs = document.exitFullscreen;
    const origFsElDesc = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');

    let activeFsEl: Element | null = null;
    const reqFsMock = vi.fn(() => {
      activeFsEl = document.documentElement;
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    });
    const exitFsMock = vi.fn(() => {
      activeFsEl = null;
      document.dispatchEvent(new Event('fullscreenchange'));
      return Promise.resolve();
    });
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => activeFsEl,
    });
    document.documentElement.requestFullscreen =
      reqFsMock as unknown as typeof document.documentElement.requestFullscreen;
    document.exitFullscreen = exitFsMock as unknown as typeof document.exitFullscreen;

    saveReaderSettings({ ...loadReaderSettings(), readingMode: 'paginated' });
    window.location.hash = `#/reader/${meta.pathHash}`;

    const host = document.createElement('div');
    document.body.appendChild(host);

    try {
      render(h(App, { needRefresh: false }), host);
      await waitForReaderLoaded(host);

      const fsBtn = host.querySelector(
        '[data-testid="reader-fullscreen-btn"]'
      ) as HTMLButtonElement;
      expect(fsBtn).not.toBeNull();
      fsBtn.click();
      await new Promise((r) => setTimeout(r, 30));

      expect(reqFsMock).toHaveBeenCalledTimes(1);
      expect(host.querySelector('.reader-shell-fullscreen')).not.toBeNull();

      // Simulate native browser Esc / hardware Back exiting fullscreen via fullscreenchange
      activeFsEl = null;
      document.dispatchEvent(new Event('fullscreenchange'));
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('.reader-shell-fullscreen')).toBeNull();

      // Re-enter fullscreen via bottom bar then exit via UI button -> calls document.exitFullscreen()
      (host.querySelector('[data-testid="reader-fullscreen-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 30));
      (host.querySelector('[data-testid="exit-fullscreen-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      expect(exitFsMock).toHaveBeenCalledTimes(1);
      expect(host.querySelector('.reader-shell-fullscreen')).toBeNull();

      // Graceful rejection handling when requestFullscreen rejects
      reqFsMock.mockImplementationOnce(() => Promise.reject(new Error('denied')));
      (host.querySelector('[data-testid="reader-fullscreen-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('.reader-shell-fullscreen')).not.toBeNull();
    } finally {
      render(null, host);
      host.remove();
      window.location.hash = origHash;
      document.documentElement.requestFullscreen = origReqFs;
      document.exitFullscreen = origExitFs;
      if (origFsElDesc) {
        Object.defineProperty(document, 'fullscreenElement', origFsElDesc);
      } else {
        delete (document as unknown as Record<string, unknown>).fullscreenElement;
      }
    }
  });

  it('switches tabs on horizontal topbar swipes and ignores vertical/diagonal swipes', async () => {
    expect(resolveTopbarSwipeTab('library', -60, 5)).toBe('reader');
    expect(resolveTopbarSwipeTab('reader', -60, 5)).toBe('settings');
    expect(resolveTopbarSwipeTab('settings', 60, 5)).toBe('reader');
    expect(resolveTopbarSwipeTab('reader', 60, 5)).toBe('library');
    expect(resolveTopbarSwipeTab('library', -40, 0)).toBeNull();
    expect(resolveTopbarSwipeTab('library', -60, 50)).toBeNull();

    const origHash = window.location.hash;
    window.location.hash = '#/library';

    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      render(h(App, { needRefresh: false }), host);
      await new Promise((r) => setTimeout(r, 30));

      const bottomNav = host.querySelector('[data-testid="app-bottom-bar"]') as HTMLElement;
      const fireSwipe = (el: HTMLElement, x1: number, y1: number, x2: number, y2: number) => {
        const ts = new Event('touchstart', { bubbles: true }) as Event & {
          touches: Array<{ clientX: number; clientY: number }>;
        };
        Object.defineProperty(ts, 'touches', { value: [{ clientX: x1, clientY: y1 }] });
        el.dispatchEvent(ts);
        const te = new Event('touchend', { bubbles: true }) as Event & {
          changedTouches: Array<{ clientX: number; clientY: number }>;
        };
        Object.defineProperty(te, 'changedTouches', { value: [{ clientX: x2, clientY: y2 }] });
        el.dispatchEvent(te);
      };

      // Horizontal swipe left on app bottom bar: Library -> Reader (app-bottom-bar unmounts inside Reader view)
      fireSwipe(bottomNav, 260, 20, 180, 25);
      await new Promise((r) => setTimeout(r, 20));
      expect(window.location.hash).toBe('#/reader');
      expect(host.querySelector('[data-testid="app-bottom-bar"]')).toBeNull();

      // Navigate to Settings where app-bottom-bar is rendered
      window.location.hash = '#/settings';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await new Promise((r) => setTimeout(r, 20));
      const settingsBottomNav = host.querySelector('[data-testid="app-bottom-bar"]') as HTMLElement;
      expect(settingsBottomNav).not.toBeNull();

      // Diagonal swipe is ignored
      fireSwipe(settingsBottomNav, 100, 20, 160, 90);
      await new Promise((r) => setTimeout(r, 20));
      expect(window.location.hash).toBe('#/settings');

      // Horizontal swipe right on app bottom bar: Settings -> Reader
      fireSwipe(settingsBottomNav, 100, 20, 180, 24);
      await new Promise((r) => setTimeout(r, 20));
      expect(window.location.hash).toBe('#/reader');
    } finally {
      render(null, host);
      host.remove();
      window.location.hash = origHash;
    }
  });

  it('opens a dropdown popover on topbar language button when more than 2 locales are registered', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const threeLocales = [
      { code: 'en', nativeName: 'English', shortCode: 'EN' },
      { code: 'ru', nativeName: 'Русский', shortCode: 'RU' },
      { code: 'de', nativeName: 'Deutsch', shortCode: 'DE' },
    ];
    try {
      render(h(App, { needRefresh: false, availableLocales: threeLocales }), host);
      await new Promise((r) => setTimeout(r, 25));

      const langBtn = host.querySelector('[data-testid="topbar-lang-btn"]') as HTMLButtonElement;
      expect(langBtn.getAttribute('aria-haspopup')).toBe('menu');
      expect(host.querySelector('[data-testid="topbar-lang-menu"]')).toBeNull();

      // Clicking opens the popover listing Auto + all 3 locales
      langBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      const menu = host.querySelector('[data-testid="topbar-lang-menu"]') as HTMLElement;
      expect(menu).not.toBeNull();
      expect(menu.querySelector('[data-testid="topbar-lang-option-auto"]')).not.toBeNull();
      expect(menu.querySelector('[data-testid="topbar-lang-option-en"]')?.textContent).toBe(
        'English'
      );
      expect(menu.querySelector('[data-testid="topbar-lang-option-ru"]')?.textContent).toBe(
        'Русский'
      );
      expect(menu.querySelector('[data-testid="topbar-lang-option-de"]')?.textContent).toBe(
        'Deutsch'
      );

      // Selecting an option updates label and closes menu; reset cleanly afterwards
      (menu.querySelector('[data-testid="topbar-lang-option-ru"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="topbar-lang-menu"]')).toBeNull();
      expect(langBtn.querySelector('.bottom-bar-label')?.textContent).toBe('RU');

      langBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      (host.querySelector('[data-testid="topbar-lang-option-auto"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it('adopts the furthest concurrent position silently but honors one-sided rewinds', async () => {
    const mkState = (updatedAt: number, percent: number, chIdx = 0): BookStateRecord => ({
      pathHash: 'sync-book',
      updatedAt,
      percent,
      anchor: {
        chapterId: `ch-${chIdx}`,
        chapterIndex: chIdx,
        blockIndex: 0,
        charOffset: 0,
        contextBefore: '',
        contextAfter: 'Text',
        globalPercent: percent,
        updatedAt,
      },
    });

    // 1) remote.updatedAt <= sessionBaseUpdatedAt -> local wins silently
    const localNewer = mkState(2000, 35, 0);
    const remoteOld = mkState(1000, 15, 0);
    expect(resolveStateConflict(1000, localNewer, remoteOld)).toEqual({
      outcome: 'local-silent',
      winner: localNewer,
    });

    // 2) remote > base and user has NOT moved locally (local === base) -> remote wins silently
    const baseLocal = mkState(1000, 10, 0);
    const remoteAhead = mkState(3000, 50, 1);
    expect(resolveStateConflict(1000, baseLocal, remoteAhead)).toEqual({
      outcome: 'remote-silent',
      winner: remoteAhead,
    });

    // Both moved: further wins even against a more recent, shorter position.
    const localMoved = mkState(2500, 22, 0);
    expect(resolveStateConflict(1000, localMoved, remoteAhead)).toEqual({
      outcome: 'remote-silent',
      winner: remoteAhead,
    });

    expect(resolveStateConflict(1000, remoteAhead, mkState(4000, 40)).winner).toEqual(remoteAhead);
    expect(resolveStateConflict(1000, localMoved, mkState(4000, 22)).winner.updatedAt).toBe(4000);
    expect(
      resolveStateConflict(baseLocal, mkState(4000, 4), { ...baseLocal, updatedAt: 5000 }).winner
        .percent
    ).toBe(4);
    expect(
      resolveStateConflict(baseLocal, { ...baseLocal, updatedAt: 5000 }, mkState(4000, 4)).winner
        .percent
    ).toBe(4);

    // Reader adoption follows the same resolution.
    const meta = makeMeta({
      pathHash: 'sync-ui-book',
      chapterCount: 2,
      chapterWeights: [1000, 1000],
    });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Chapter Zero',
        html: '<p data-block="0">Opening words chapter zero</p>',
        charCount: 100,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
      {
        pathHash: meta.pathHash,
        chapterIndex: 1,
        chapterId: 'ch-1',
        title: 'Chapter One',
        html: '<p data-block="0">Remote chapter one paragraph</p>',
        charCount: 100,
        cumulativeCharOffset: 100,
        blockCount: 1,
      },
    ]);
    await putBookState({
      pathHash: meta.pathHash,
      updatedAt: 1000,
      percent: 10,
      anchor: {
        chapterId: 'ch-0',
        chapterIndex: 0,
        blockIndex: 0,
        charOffset: 0,
        contextBefore: '',
        contextAfter: 'Opening words',
        globalPercent: 10,
        updatedAt: 1000,
      },
    });
    saveReaderSettings({ ...loadReaderSettings(), readingMode: 'chapter-scroll' });

    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      const renderWithRemote = (remote: BookStateRecord | null) =>
        render(
          h(ReaderView, {
            pathHash: meta.pathHash,
            themeMode: 'light',
            onCycleTheme: () => {},
            isFullscreen: false,
            onFullscreenChange: () => {},
            remoteStateCandidate: remote,
          }),
          host
        );

      renderWithRemote(null);
      await waitForReaderLoaded(host);

      // Case A: User hasn't moved -> remote adopts silently into Chapter One
      renderWithRemote({
        pathHash: meta.pathHash,
        updatedAt: 2000,
        percent: 55,
        anchor: {
          chapterId: 'ch-1',
          chapterIndex: 1,
          blockIndex: 0,
          charOffset: 0,
          contextBefore: '',
          contextAfter: 'Remote chapter',
          globalPercent: 55,
          updatedAt: 2000,
        },
      });
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="sync-conflict-banner"]')).toBeNull();
        expect(host.querySelector('[data-testid="reader-compact-header"]')?.textContent).toContain(
          'Chapter One'
        );
      });

      // Case B: both move; the further cloud anchor is adopted without prompting.
      (host.querySelector('[data-testid="scroll-prev-chapter-btn"]') as HTMLButtonElement).click();
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="reader-compact-header"]')?.textContent).toContain(
          'Chapter Zero'
        );
      });

      renderWithRemote({
        pathHash: meta.pathHash,
        updatedAt: 9999999999999,
        percent: 75,
        anchor: {
          chapterId: 'ch-1',
          chapterIndex: 1,
          blockIndex: 0,
          charOffset: 0,
          contextBefore: '',
          contextAfter: 'Remote chapter',
          globalPercent: 75,
          updatedAt: 9999999999999,
        },
      });
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="sync-conflict-banner"]')).toBeNull();
        expect(host.querySelector('[data-testid="reader-compact-header"]')?.textContent).toContain(
          'Chapter One'
        );
      });
      await vi.waitFor(async () => {
        expect((await getBookState(meta.pathHash))?.percent).toBe(75);
      });

      const toggle = host.querySelector('[data-testid="reader-bookmark-btn"]') as HTMLButtonElement;
      toggle.click();
      await vi.waitFor(async () =>
        expect((await getBookState(meta.pathHash))?.bookmarks).toHaveLength(1)
      );
      const saved = (await getBookState(meta.pathHash))!;
      const id = saved.bookmarks![0]!.id;
      toggle.click();
      const confirm = await vi.waitFor(() => {
        const button = host.querySelector<HTMLButtonElement>(
          '[data-testid="confirm-dialog-confirm"]'
        );
        expect(button).not.toBeNull();
        return button!;
      });
      expect((await getBookState(meta.pathHash))?.bookmarkTombstones?.[id]).toBeUndefined();
      confirm.click();
      await vi.waitFor(async () =>
        expect((await getBookState(meta.pathHash))?.bookmarkTombstones?.[id]).toBeDefined()
      );
      renderWithRemote({ ...saved, updatedAt: saved.updatedAt + 1 });
      await vi.waitFor(async () =>
        expect((await getBookState(meta.pathHash))?.bookmarks).toEqual([])
      );
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it('replaces Menu with Library in nested cloud folders and restores it on exit', async () => {
    const originalUrl = window.location.href;
    const previousStore = getConnectionStore();
    const entries = new Map<string, string>();
    const store = new ConnectionStore({
      storage: {
        getItem: (key) => entries.get(key) ?? null,
        setItem: (key, value) => {
          entries.set(key, value);
        },
        removeItem: (key) => {
          entries.delete(key);
        },
      },
    });
    const sourceId = 'webdav:cloud-exit';
    store.upsertWebDavConnection({ sourceId, baseUrl: 'https://dav.test/dav' });
    const rootEntries = [
      { id: 'author', name: 'Author', relativePath: 'Author', isFolder: true, size: 0, mtime: 100 },
    ];
    let finishNested!: (entries: typeof rootEntries) => void;
    const pendingNested = new Promise<typeof rootEntries>((resolve) => {
      finishNested = resolve;
    });
    const listDirectory = vi.fn(async (path: string) =>
      path === '' ? rootEntries : pendingNested
    );
    const provider: BookSourceProvider = {
      sourceId,
      providerType: 'webdav',
      displayName: 'Test WebDAV',
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory,
      getFileMeta: async () => null,
      downloadFileStream: async () => new ReadableStream(),
    };
    vi.spyOn(store, 'getBookSourceProvider').mockReturnValue(provider);
    setConnectionStoreForTests(store);
    const nestedHash = '#/cloud/webdav%3Acloud-exit?path=Author%2FSeries%2FVolume';
    const host = document.createElement('div');
    document.body.appendChild(host);
    const find = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);

    try {
      window.history.replaceState(null, '', nestedHash);
      render(h(App, { needRefresh: false }), host);
      await vi.waitFor(() => {
        expect(find('cloud-browser-view')).not.toBeNull();
        expect(find('bottom-nav-library')).not.toBeNull();
        expect(find('library-menu-btn')).toBeNull();
        expect(listDirectory).toHaveBeenCalledWith('Author/Series/Volume');
      });
      find('bottom-nav-library')!.click();
      await vi.waitFor(() => {
        expect(window.location.hash).toBe('#/library');
        expect(find('cloud-browser-view')).toBeNull();
        expect(find('library-menu-btn')).not.toBeNull();
        expect(find('bottom-nav-library')).toBeNull();
      });
      expect(listDirectory.mock.calls).toEqual([['Author/Series/Volume']]);
      finishNested(rootEntries);
      await pendingNested;
      expect(find('cloud-browser-view')).toBeNull();

      find(`quick-source-${sourceId}`)!.click();
      await vi.waitFor(() => expect(find('cloud-folder-Author')).not.toBeNull());
      expect(find('bottom-nav-library')).not.toBeNull();
      window.history.replaceState(null, '', '#/library');
      window.dispatchEvent(new PopStateEvent('popstate'));
      await vi.waitFor(() => expect(find('library-menu-btn')).not.toBeNull());
    } finally {
      render(null, host);
      host.remove();
      setConnectionStoreForTests(previousStore);
      window.history.replaceState(null, '', originalUrl);
    }
  });

  it('previews desktop progress and seeks once on release while click and touch still open the dialog', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onSeek = vi.fn();
    const onClick = vi.fn();
    const metrics = buildChapterMetrics(makeMeta());
    const mount = (canSeek: boolean) =>
      render(
        h(ChapterTickProgressBar, {
          metrics,
          globalPercent: 25,
          onClick,
          onSeek: canSeek ? onSeek : undefined,
        }),
        host
      );
    try {
      mount(true);
      const bar = host.querySelector<HTMLButtonElement>(
        '[data-testid="chapter-tick-progress-bar"]'
      )!;
      vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 0, 100, 8));
      bar.setPointerCapture = vi.fn();
      bar.hasPointerCapture = () => true;
      bar.releasePointerCapture = vi.fn();
      const pointer = (type: string, clientX: number, pointerType = 'mouse') => {
        bar.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerId: 1,
            isPrimary: true,
            pointerType,
            button: 0,
            clientX,
          })
        );
      };
      const click = () => bar.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      const preview = () => bar.querySelector('.reader-progress-preview');

      pointer('pointerdown', 42);
      pointer('pointermove', 44);
      expect(preview()).toBeNull();
      pointer('pointermove', 70);
      await vi.waitFor(() => expect(preview()?.textContent).toContain('50'));
      expect(onSeek).not.toHaveBeenCalled();
      pointer('pointerup', 150);
      click();
      expect(onSeek.mock.calls).toEqual([[100]]);
      expect(onClick).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(preview()).toBeNull());

      pointer('pointerdown', 42);
      pointer('pointermove', 60);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      pointer('pointerup', 0);
      click();
      expect(onSeek).toHaveBeenCalledTimes(1);
      expect(onClick).not.toHaveBeenCalled();

      pointer('pointerdown', 42);
      pointer('pointermove', 0);
      pointer('pointerup', 0);
      click();
      expect(onSeek.mock.calls).toEqual([[100], [0]]);

      pointer('pointerdown', 42, 'touch');
      pointer('pointermove', 70, 'touch');
      pointer('pointerup', 70, 'touch');
      click();
      expect(onSeek).toHaveBeenCalledTimes(2);
      expect(onClick).toHaveBeenCalledTimes(1);

      mount(false);
      pointer('pointerdown', 42);
      pointer('pointermove', 70);
      pointer('pointerup', 70);
      click();
      expect(onSeek).toHaveBeenCalledTimes(2);
      expect(onClick).toHaveBeenCalledTimes(2);
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it('applies the OAuth return route before considering the last opened book', async () => {
    const originalUrl = window.location.href;
    const store = getConnectionStore();
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      await putBookMetadata(makeMeta({ pathHash: 'oauth-startup-book', lastOpenedAt: Date.now() }));
      window.history.replaceState(null, '', '/folio/#/settings');
      await store.createPendingDropboxAuth({ appKey: 'test-oauth-return' });
      window.history.replaceState(null, '', '/folio/?error=access_denied');

      render(h(App, { needRefresh: false }), host);

      await vi.waitFor(() => {
        expect(window.location.hash).toBe('#/settings');
        expect(host.querySelector('[data-testid="settings-view"]')).not.toBeNull();
      });
      expect(window.location.search).toBe('');
      expect(host.querySelector('[data-testid="reader-view"]')).toBeNull();
    } finally {
      render(null, host);
      host.remove();
      window.history.replaceState(null, '', originalUrl);
    }
  });

  it('opens last read book directly in non-fullscreen Reader view on startup when hash is empty, else opens Library', async () => {
    const origHash = window.location.hash;
    window.location.hash = '';

    // 1) No books in cache -> lands on Library with unified bottom bar (Reader tab disabled)
    const hostEmpty = document.createElement('div');
    document.body.appendChild(hostEmpty);
    try {
      render(h(App, { needRefresh: false }), hostEmpty);
      await vi.waitFor(() => {
        expect(hostEmpty.querySelector('[data-testid="app-bottom-bar"]')).not.toBeNull();
      });
      expect(hostEmpty.querySelector('[data-testid="reader-view"]')).toBeNull();
      expect(hostEmpty.querySelector('.topbar')).toBeNull();
      const appBottomBar = hostEmpty.querySelector('[data-testid="app-bottom-bar"]') as HTMLElement;
      expect(appBottomBar).not.toBeNull();
      expect(appBottomBar.querySelectorAll('.reader-bottom-bar-left > button')).toHaveLength(3);
      expect(appBottomBar.querySelector('[data-testid="library-menu-btn"]')).not.toBeNull();
      expect(appBottomBar.querySelector('[data-testid="bottom-nav-library"]')).toBeNull();
      expect(appBottomBar.querySelector('[data-testid="bottom-nav-settings"]')).not.toBeNull();
      const readerNavBtn = appBottomBar.querySelector(
        '[data-testid="bottom-nav-reader"]'
      ) as HTMLButtonElement;
      expect(readerNavBtn).not.toBeNull();
      expect(readerNavBtn.disabled).toBe(true);
    } finally {
      render(null, hostEmpty);
      hostEmpty.remove();
    }

    // 2) Add a cached book and mount App with empty hash -> opens Reader non-fullscreen immediately
    const meta = makeMeta({ pathHash: 'startup-book', lastOpenedAt: Date.now() });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Startup Chapter',
        html: '<p data-block="0">Welcome back</p>',
        charCount: 50,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);
    saveReaderSettings({ ...loadReaderSettings(), readingMode: 'chapter-scroll' });
    window.location.hash = '';

    const hostWithBook = document.createElement('div');
    document.body.appendChild(hostWithBook);
    try {
      render(h(App, { needRefresh: false }), hostWithBook);
      await new Promise((r) => setTimeout(r, 70));
      const readerEl = hostWithBook.querySelector('[data-testid="reader-view"]');
      expect(readerEl).not.toBeNull();
      expect(readerEl?.classList.contains('reader-shell-fullscreen')).toBe(false);
      expect(hostWithBook.querySelector('[data-testid="app-bottom-bar"]')).toBeNull();

      // Bottom chrome stack places progress bar & status bar directly under book text, with bottom control bar at the very bottom
      const bottomChrome = hostWithBook.querySelector('.reader-bottom-chrome') as HTMLElement;
      expect(bottomChrome).not.toBeNull();
      const stackClasses = Array.from(bottomChrome.children).map((el) => el.className);
      expect(stackClasses[0]).toContain('reader-progress-bar');
      expect(stackClasses[1]).toContain('reader-status-bar');
      expect(stackClasses[2]).toContain('reader-bottom-bar');

      // Unified bottom bar: [Library] [Menu] [Settings] on left and [Fullscreen] [Theme] [TOC] [Search] [Bookmark] on desktop right
      const bottomBar = hostWithBook.querySelector(
        '[data-testid="reader-bottom-bar"]'
      ) as HTMLElement;
      expect(bottomBar).not.toBeNull();
      const leftOrder = Array.from(
        bottomBar.querySelectorAll('.reader-bottom-bar-left > button[data-testid]')
      ).map((el) => el.getAttribute('data-testid'));
      expect(leftOrder).toEqual(['reader-library-btn', 'reader-menu-btn', 'reader-settings-btn']);
      const rightOrder = Array.from(
        bottomBar.querySelectorAll('.reader-bottom-bar-right > button[data-testid]')
      ).map((el) => el.getAttribute('data-testid'));
      expect(rightOrder).toEqual([
        'reader-fullscreen-btn',
        'reader-theme-cycle-btn',
        'toggle-toc-btn',
        'reader-search-btn',
        'reader-bookmark-btn',
      ]);
      for (const id of [...leftOrder, ...rightOrder]) {
        const btn = bottomBar.querySelector(`[data-testid="${id}"]`);
        expect(btn).not.toBeNull();
        expect(btn?.querySelector('svg')).not.toBeNull();
      }

      // Open Side Drawer: strictly non-duplicated reader tools (no Library, TOC, Settings, Jump, Search, Theme, or Fullscreen duplicates)
      (bottomBar.querySelector('[data-testid="reader-menu-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 15));
      const drawer = hostWithBook.querySelector('[data-testid="reader-drawer"]') as HTMLElement;
      expect(drawer).not.toBeNull();
      for (const dupId of [
        'drawer-library-btn',
        'drawer-toc-btn',
        'drawer-settings-btn',
        'drawer-jump-btn',
        'drawer-search-btn',
        'reader-library-btn',
        'reader-settings-btn',
        'reader-theme-cycle-btn',
        'reader-fullscreen-btn',
        'reader-search-btn',
      ]) {
        expect(drawer.querySelector(`[data-testid="${dupId}"]`)).toBeNull();
      }
      for (const id of ['toggle-info-btn', 'prev-chapter-btn', 'next-chapter-btn']) {
        const btn = drawer.querySelector(`[data-testid="${id}"]`);
        expect(btn).not.toBeNull();
        expect(btn?.querySelector('svg')).not.toBeNull();
      }
      expect(drawer.querySelector('[data-testid="reading-mode-select"]')).not.toBeNull();
      expect(drawer.querySelector('[data-testid="drawer-lang-select"]')).not.toBeNull();
      expect(drawer.querySelector('[data-testid="drawer-font-dec-btn"]')).not.toBeNull();
      expect(drawer.querySelector('[data-testid="drawer-font-inc-btn"]')).not.toBeNull();

      // Switch to paginated mode inside drawer to verify short Animation label without clipping
      const modeSelect = drawer.querySelector(
        '[data-testid="reading-mode-select"]'
      ) as HTMLSelectElement;
      modeSelect.value = 'paginated';
      modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));
      const animSelect = drawer.querySelector(
        '[data-testid="page-animation-select"]'
      ) as HTMLSelectElement;
      expect(animSelect).not.toBeNull();
      expect(
        animSelect.closest('.drawer-control-row')?.querySelector('.drawer-control-label')
          ?.textContent
      ).toBe('Animation');
    } finally {
      render(null, hostWithBook);
      hostWithBook.remove();
      window.history.replaceState?.(null, '', origHash || '#/');
    }
  });

  it('reports virtual chapter pages, not rendered columns, and keeps the preview until a slide has landed', async () => {
    // Weight 3072 / 1024 chars per page = 3 virtual pages, while the
    // mocked prose width renders only 2 columns.
    const book = makeMeta({ pathHash: 'slide-note', chapterCount: 1, chapterWeights: [3072] });
    const chapter: ChapterRecord = {
      pathHash: book.pathHash,
      chapterIndex: 0,
      chapterId: 'ch-0',
      title: 'Notes',
      html: '<p data-block="0">Text <a data-footnote="n">1</a></p><p data-block="1">Last line</p>',
      charCount: 120,
      cumulativeCharOffset: 0,
      blockCount: 2,
    };
    await putFootnotesBatch([
      { pathHash: book.pathHash, noteId: 'n', title: '1', html: '<p>Note</p>' },
    ]);
    const host = document.body.appendChild(document.createElement('div'));
    const location = vi.fn();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList.contains('paginated-prose')) return new DOMRect(0, 0, 1032, 400);
      if (this.classList.contains('paginated-end-sentinel')) return new DOMRect(1064, 0, 1, 1);
      return new DOMRect(0, 0, 500, 400);
    });
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
      this: HTMLElement
    ) {
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    });
    const props = {
      book,
      chapter,
      metrics: buildChapterMetrics(book),
      fontSize: 18,
      animation: 'slide' as const,
      initialTarget: { kind: 'start' as const, chapterIndex: 0, revision: 1 },
      enableTapZones: false,
      enableSwipe: false,
      enablePinchZoom: false,
      onRequestChapter: vi.fn(),
      onLocationChange: location,
      onOpenFootnote: vi.fn(),
      onTapZone: vi.fn(),
      onFontSizeChange: vi.fn(),
    };
    try {
      render(h(PaginatedView, { ...props, turnRequest: null }), host);
      const preview = () => host.querySelector('.paginated-footnote-preview');
      await vi.waitFor(() => expect(preview()?.textContent).toContain('Note'));
      expect(location).toHaveBeenLastCalledWith(
        expect.objectContaining({ totalPagesInChapter: 3 })
      );
      const columns = host.querySelector<HTMLElement>('.paginated-columns')!;
      const animations = vi.fn().mockReturnValue([{ playState: 'running' }]);
      columns.getAnimations = animations;
      render(h(PaginatedView, { ...props, turnRequest: { direction: 'next', seq: 1 } }), host);
      await vi.waitFor(() => expect(columns.style.transform).toContain('-532px'));
      expect(preview()).not.toBeNull();
      animations.mockReturnValue([]);
      columns.dispatchEvent(
        Object.assign(new Event('transitionend'), { propertyName: 'transform' })
      );
      await vi.waitFor(() => expect(preview()).toBeNull());
      expect(location).toHaveBeenLastCalledWith(
        expect.objectContaining({ pageInChapter: 3, totalPagesInChapter: 3, chapterFraction: 1 })
      );
    } finally {
      render(null, host);
      host.remove();
      vi.restoreAllMocks();
    }
  });

  it.each(['slide', 'cover', 'fade', 'none'] as const)(
    'uses the selected %s animation when a backward turn restores the hidden chapter prefix',
    async (animation) => {
      const book = makeMeta({ pathHash: 'reflow-turn', chapterCount: 1, chapterWeights: [10] });
      const chapter: ChapterRecord = {
        pathHash: book.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Turn',
        html: '<p data-block="0">Alpha beta</p>',
        charCount: 10,
        cumulativeCharOffset: 0,
        blockCount: 1,
      };
      const host = document.body.appendChild(document.createElement('div'));
      const fixture = document.createElement('div');
      fixture.innerHTML = chapter.html;
      const anchor = buildAnchorFromBlock(chapter, fixture.firstElementChild!, 6, 50);
      const props = {
        book,
        chapter,
        metrics: buildChapterMetrics(book),
        fontSize: 18,
        animation,
        initialTarget: { kind: 'anchor' as const, chapterIndex: 0, revision: 2, anchor },
        enableTapZones: false,
        enableSwipe: false,
        enablePinchZoom: false,
        onRequestChapter: vi.fn(),
        onLocationChange: vi.fn(),
        onOpenFootnote: vi.fn(),
        onTapZone: vi.fn(),
        onFontSizeChange: vi.fn(),
      };
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement
      ) {
        return new DOMRect(0, 0, this.classList.contains('paginated-prose') ? 1032 : 500, 400);
      });
      vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 220, 10, 20)
      );
      vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
        new DOMRect(0, 220, 10, 20),
      ] as unknown as DOMRectList);
      try {
        render(h(PaginatedView, { ...props, turnRequest: null }), host);
        await vi.waitFor(() => expect(host.querySelector('[hidden]')?.textContent).toBe('Alpha '));
        const columns = host.querySelector<HTMLElement>('.paginated-columns')!;
        const viewport = host.querySelector<HTMLElement>('.paginated-viewport')!;
        const starts: string[] = [];
        Object.defineProperty(columns, 'offsetWidth', {
          get() {
            starts.push(columns.style.transform);
            return 500;
          },
        });
        viewport.animate = vi.fn();
        render(h(PaginatedView, { ...props, turnRequest: { direction: 'prev', seq: 1 } }), host);
        await vi.waitFor(() => expect(host.querySelector('[hidden]')).toBeNull());
        expect(props.onRequestChapter).not.toHaveBeenCalled();
        expect(columns.style.transform).toContain('translate3d(-0px');
        expect(starts.some((value) => value.includes('-532px'))).toBe(animation === 'slide');
        expect(columns.classList.contains('paginated-slide-transition')).toBe(
          animation === 'slide'
        );
        expect(!!host.querySelector('.paginated-cover-flap-prev')).toBe(animation === 'cover');
        expect(viewport.animate).toHaveBeenCalledTimes(animation === 'fade' ? 1 : 0);
      } finally {
        render(null, host);
        host.remove();
        vi.restoreAllMocks();
      }
    }
  );

  it('supports AlReader-style Page Flip (Cover) animation on Paginated turns', async () => {
    const meta = makeMeta({ pathHash: 'cover-anim-book', chapterCount: 1, chapterWeights: [1024] });
    const chapter: ChapterRecord = {
      pathHash: meta.pathHash,
      chapterIndex: 0,
      chapterId: 'ch-0',
      title: 'Cover Anim',
      html: '<p data-block="0">Page 1</p><p data-block="1">Page 2</p><p data-block="2">Page 3</p>',
      charCount: 120,
      cumulativeCharOffset: 0,
      blockCount: 3,
    };
    const origGetBCR = HTMLElement.prototype.getBoundingClientRect;
    const origGetClientRects = HTMLElement.prototype.getClientRects;
    HTMLElement.prototype.getBoundingClientRect = function () {
      const el = this as HTMLElement;
      if (
        el.classList?.contains('paginated-stage') ||
        el.getAttribute?.('data-testid') === 'paginated-viewport'
      ) {
        return new DOMRect(0, 0, 500, 400);
      }
      if (el.getAttribute?.('data-testid') === 'paginated-columns') {
        return new DOMRect(0, 0, 1564, 400);
      }
      if (el.classList?.contains('paginated-prose')) {
        return new DOMRect(0, 0, 1564, 400);
      }
      return new DOMRect(0, 0, 460, 40);
    };
    HTMLElement.prototype.getClientRects = function () {
      return [new DOMRect(0, 0, 460, 40)] as unknown as DOMRectList;
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      const renderPag = (turnReq: { direction: 'prev' | 'next'; seq: number } | null) =>
        render(
          h(PaginatedView, {
            book: meta,
            chapter,
            metrics: buildChapterMetrics(meta, [chapter], 1024),
            animation: 'cover',
            fontSize: 18,
            initialTarget: { kind: 'start', chapterIndex: 0, revision: 1 },
            turnRequest: turnReq,
            enableTapZones: false,
            enableSwipe: false,
            enablePinchZoom: false,
            onRequestChapter: () => {},
            onLocationChange: () => {},
            onOpenFootnote: () => {},
            onTapZone: () => {},
            onFontSizeChange: () => {},
          }),
          host
        );

      renderPag(null);
      await new Promise((r) => setTimeout(r, 30));
      expect(host.querySelector('[data-testid="paginated-cover-flap"]')).toBeNull();

      renderPag({ direction: 'next', seq: 1 });
      await new Promise((r) => setTimeout(r, 20));
      const flap = host.querySelector('[data-testid="paginated-cover-flap"]') as HTMLElement;
      expect(flap).not.toBeNull();
      expect(flap.classList.contains('paginated-cover-flap-next')).toBe(true);

      renderPag({ direction: 'prev', seq: 2 });
      await new Promise((r) => setTimeout(r, 20));
      const prevFlap = host.querySelector('[data-testid="paginated-cover-flap"]') as HTMLElement;
      expect(prevFlap.classList.contains('paginated-cover-flap-prev')).toBe(true);
    } finally {
      render(null, host);
      host.remove();
      HTMLElement.prototype.getBoundingClientRect = origGetBCR;
      HTMLElement.prototype.getClientRects = origGetClientRects;
    }
  });

  it('unlocks touch text selection on stationary ~400ms long-press and ignores rapid double-taps', async () => {
    const meta = makeMeta({
      pathHash: 'longpress-select-book',
      chapterCount: 1,
      chapterWeights: [900],
    });
    const chapter: ChapterRecord = {
      pathHash: meta.pathHash,
      chapterIndex: 0,
      chapterId: 'ch-0',
      title: 'Selection Chapter',
      html: '<p data-block="0">Alpha remarkable paragraph word here.</p>',
      charCount: 38,
      cumulativeCharOffset: 0,
      blockCount: 1,
    };

    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    const origCaretPos = (document as Document & { caretPositionFromPoint?: unknown })
      .caretPositionFromPoint;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const onTapZone = vi.fn();

    try {
      render(
        h(ChapterScrollView, {
          book: meta,
          chapter,
          metrics: buildChapterMetrics(meta),
          fontSize: 18,
          enableTapZones: true,
          initialTarget: { kind: 'start', chapterIndex: 0, revision: 1 },
          turnRequest: null,
          onRequestChapter: () => {},
          onLocationChange: () => {},
          onOpenFootnote: () => {},
          onTapZone,
        }),
        host
      );
      await new Promise((r) => setTimeout(r, 30));

      const prose = host.querySelector('[data-testid="reader-chapter-content"]') as HTMLElement;
      expect(prose.classList.contains('reader-touch-selectable')).toBe(true);
      expect(prose.classList.contains('touch-selection-active')).toBe(false);

      const textNode = prose.querySelector('p')?.firstChild as Text;
      expect(textNode?.textContent).toContain('remarkable');

      // Direct selectWordAtPoint selects whole word cleanly.
      (document as unknown as Record<string, unknown>).caretPositionFromPoint = () => ({
        offsetNode: textNode,
        offset: 8,
        getClientRect: () => null,
      });
      const selected = selectWordAtPoint(100, 100, prose);
      expect(selected).toBe(true);
      expect(window.getSelection()?.toString()).toBe('remarkable');
      window.getSelection()?.removeAllRanges();

      // Rapid tap does NOT trigger touch-selection-active.
      const touchEvt = (type: string, x: number, y: number) => {
        const ev = new Event(type, { bubbles: true });
        Object.defineProperty(ev, 'touches', {
          value: type === 'touchend' ? [] : [{ clientX: x, clientY: y }],
        });
        return ev;
      };
      prose.dispatchEvent(touchEvt('touchstart', 100, 100));
      await new Promise((r) => setTimeout(r, 40));
      prose.dispatchEvent(touchEvt('touchend', 100, 100));
      expect(prose.classList.contains('touch-selection-active')).toBe(false);

      // Dragging finger > 10px cancels long-press activation.
      prose.dispatchEvent(touchEvt('touchstart', 100, 100));
      prose.dispatchEvent(touchEvt('touchmove', 130, 100));
      await new Promise((r) => setTimeout(r, LONG_PRESS_DURATION_MS + 40));
      prose.dispatchEvent(touchEvt('touchend', 130, 100));
      expect(prose.classList.contains('touch-selection-active')).toBe(false);

      // Stationary hold >= 400ms unlocks touch-selection-active, selects word, and suppresses tap-zone click.
      prose.dispatchEvent(touchEvt('touchstart', 100, 100));
      await new Promise((r) => setTimeout(r, LONG_PRESS_DURATION_MS + 40));
      expect(prose.classList.contains('touch-selection-active')).toBe(true);
      expect(window.getSelection()?.toString()).toBe('remarkable');

      prose.dispatchEvent(touchEvt('touchend', 100, 100));
      prose.dispatchEvent(
        new MouseEvent('click', { clientX: 100, clientY: 100, button: 0, bubbles: true })
      );
      expect(onTapZone).not.toHaveBeenCalled();

      // Clearing selection returns viewport to rapid-tap safe mode (removes touch-selection-active).
      await new Promise((r) => setTimeout(r, 140));
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((r) => setTimeout(r, 20));
      expect(prose.classList.contains('touch-selection-active')).toBe(false);
    } finally {
      window.getSelection()?.removeAllRanges();
      render(null, host);
      host.remove();
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
      (document as Document & { caretPositionFromPoint?: unknown }).caretPositionFromPoint =
        origCaretPos;
    }
  });

  it('toggles device-local extendedReadingArea in SettingsView and applies reader-shell-extended only in fullscreen', async () => {
    const meta = makeMeta({ pathHash: 'safe-area-book', chapterCount: 1, chapterWeights: [1024] });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Safe Area Chapter',
        html: '<p data-block="0">Safe area test content.</p>',
        charCount: 30,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const settingsHost = document.createElement('div');
    document.body.appendChild(settingsHost);
    const readerHost = document.createElement('div');
    document.body.appendChild(readerHost);

    try {
      render(h(SettingsView, {}), settingsHost);
      await new Promise((r) => setTimeout(r, 30));

      const checkbox = settingsHost.querySelector(
        '[data-testid="device-extended-reading-area"]'
      ) as HTMLInputElement;
      expect(checkbox).not.toBeNull();
      expect(checkbox.checked).toBe(false);
      expect(loadDeviceSettings().extendedReadingArea).toBe(false);

      // Render non-fullscreen ReaderView with extendedReadingArea=false -> no reader-shell-extended
      const renderReader = (isFullscreen: boolean) =>
        render(
          h(ReaderView, {
            pathHash: meta.pathHash,
            themeMode: 'light',
            onCycleTheme: () => {},
            isFullscreen,
            onFullscreenChange: () => {},
          }),
          readerHost
        );

      renderReader(false);
      await waitForReaderLoaded(readerHost);
      const shell = readerHost.querySelector('[data-testid="reader-view"]') as HTMLElement;
      expect(shell.classList.contains('reader-shell-extended')).toBe(false);

      // Enable extendedReadingArea via SettingsView checkbox
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      expect(loadDeviceSettings().extendedReadingArea).toBe(true);
      expect(loadSyncedSettings() as unknown as Record<string, unknown>).not.toHaveProperty(
        'extendedReadingArea'
      );

      // Non-fullscreen stays safe (no reader-shell-extended)
      renderReader(false);
      await new Promise((r) => setTimeout(r, 20));
      expect(shell.classList.contains('reader-shell-fullscreen')).toBe(false);
      expect(shell.classList.contains('reader-shell-extended')).toBe(false);

      // Fullscreen applies reader-shell-extended
      renderReader(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(shell.classList.contains('reader-shell-fullscreen')).toBe(true);
      expect(shell.classList.contains('reader-shell-extended')).toBe(true);
    } finally {
      render(null, settingsHost);
      render(null, readerHost);
      settingsHost.remove();
      readerHost.remove();
    }
  });

  it('renders 2-line AlReader-style TOC rows without indent on flat TOCs and with bullets only on nested leaves', async () => {
    const flatMeta = makeMeta({
      pathHash: 'toc-flat',
      chapterCount: 2,
      chapterWeights: [16 * 1024, 1024],
      toc: [
        {
          id: 't1',
          title: 'Very Long Chapter Title That Should Wrap Across Multiple Lines Without Ellipsis',
          chapterIndex: 0,
          children: [],
        },
        { id: 't2', title: 'Second Chapter', chapterIndex: 1, children: [] },
      ],
    });
    const nestedMeta = makeMeta({
      pathHash: 'toc-nested',
      chapterCount: 3,
      chapterWeights: [2048, 4096, 2048],
      toc: [
        {
          id: 'part-1',
          title: 'Part One',
          chapterIndex: 0,
          children: [{ id: 'sub-1', title: 'Nested Leaf Chapter', chapterIndex: 1, children: [] }],
        },
        { id: 'part-2', title: 'Top-Level Leaf Chapter', chapterIndex: 2, children: [] },
      ],
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      // 1) Flat TOC: zero toggle carets, zero spacers, zero leaf dots, zero nested lists, 2-line metadata
      render(
        h(TocModal, {
          book: flatMeta,
          metrics: buildChapterMetrics(flatMeta, undefined, 1024),
          currentChapterIndex: 0,
          bookmarks: [],
          onSelectChapter: () => {},
          onSelectBookmark: () => {},
          onDeleteBookmark: () => {},
          onClose: () => {},
        }),
        host
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelectorAll('.toc-toggle-btn')).toHaveLength(0);
      expect(host.querySelectorAll('.toc-toggle-spacer')).toHaveLength(0);
      expect(host.querySelectorAll('.toc-leaf-dot')).toHaveLength(0);
      expect(host.querySelectorAll('.toc-list-nested')).toHaveLength(0);
      const firstBtn = host.querySelector('.toc-item-btn') as HTMLElement;
      expect(firstBtn.querySelector('.toc-item-title')?.textContent).toContain('Without Ellipsis');
      const metas = Array.from(firstBtn.querySelectorAll('.toc-item-meta')).map(
        (el) => el.textContent
      );
      expect(metas).toEqual(['16 pp.', '0.0%, p. 1']);

      // 2) Hierarchical TOC: caret only on parent node, nested list indented, nested leaf has bullet dot
      render(null, host);
      render(
        h(TocModal, {
          book: nestedMeta,
          metrics: buildChapterMetrics(nestedMeta, undefined, 1024),
          currentChapterIndex: 1,
          bookmarks: [],
          onSelectChapter: () => {},
          onSelectBookmark: () => {},
          onDeleteBookmark: () => {},
          onClose: () => {},
        }),
        host
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelectorAll('.toc-toggle-btn')).toHaveLength(1);
      expect(host.querySelectorAll('.toc-list-nested')).toHaveLength(1);
      const dots = host.querySelectorAll('.toc-leaf-dot');
      expect(dots).toHaveLength(1);
      expect(dots[0]?.textContent).toBe('•');
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it('reports actual Book Cache (0 B when empty) in Library and protects clear actions with confirmation dialogs', async () => {
    const platform = getPlatform();
    const estSpy = vi.spyOn(platform, 'estimateStorage').mockResolvedValue({
      usage: 3 * 1024 * 1024,
      quota: 50 * 1024 * 1024,
      persisted: false,
    });

    await putBookState({ pathHash: 'saved-progress', updatedAt: 500, percent: 42 });
    await putCustomAsset({
      id: 'bg-1',
      kind: 'background',
      name: 'Paper',
      fileName: 'paper.png',
      mimeType: 'image/png',
      blob: new Blob([new Uint8Array(1024)]),
      data: new ArrayBuffer(1024),
      addedAt: 500,
    });

    const libHost = document.createElement('div');
    document.body.appendChild(libHost);
    const settingsHost = document.createElement('div');
    document.body.appendChild(settingsHost);

    try {
      // 1) Library with 0 cached books reports 0 B Book Cache despite 3 MB browser usage
      render(h(LibraryView, {}), libHost);
      await vi.waitFor(() => {
        expect(libHost.querySelector('[data-testid="book-cache-size"]')?.textContent).toContain(
          '0 B'
        );
      });

      // Add pinned + unpinned book, refresh Library
      await putBookMetadata(makeMeta({ pathHash: 'pinned-book', isPinned: true, fileSize: 1000 }));
      await putBookMetadata(
        makeMeta({ pathHash: 'unpinned-book', isPinned: false, fileSize: 2000 })
      );
      await putChaptersBatch([
        {
          pathHash: 'unpinned-book',
          chapterIndex: 0,
          chapterId: 'ch0',
          title: 'Unpinned',
          html: '<p>Data</p>',
          charCount: 4,
          cumulativeCharOffset: 0,
          blockCount: 1,
        },
      ]);
      render(null, libHost);
      render(h(LibraryView, {}), libHost);
      await vi.waitFor(() => {
        const clearBtn = libHost.querySelector(
          '[data-testid="clear-unpinned-cache-btn"]'
        ) as HTMLButtonElement | null;
        expect(clearBtn).not.toBeNull();
        // The button stays disabled until the storage breakdown has loaded.
        expect(clearBtn!.disabled).toBe(false);
      });

      // Click Clear unpinned -> confirmation dialog opens; Cancel keeps unpinned book
      (
        libHost.querySelector('[data-testid="clear-unpinned-cache-btn"]') as HTMLButtonElement
      ).click();
      await vi.waitFor(() => {
        expect(libHost.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
      });
      (libHost.querySelector('[data-testid="confirm-dialog-cancel"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 15));
      expect(libHost.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
      expect(await getBookMetadata('unpinned-book')).toBeDefined();

      // Confirm Clear unpinned -> deletes ONLY unpinned book, keeps pinned book, progress, custom asset
      (
        libHost.querySelector('[data-testid="clear-unpinned-cache-btn"]') as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 15));
      (
        libHost.querySelector('[data-testid="confirm-dialog-confirm"]') as HTMLButtonElement
      ).click();
      await vi.waitFor(async () => {
        expect(await getBookMetadata('unpinned-book')).toBeUndefined();
        expect(await getBookMetadata('pinned-book')).toBeDefined();
        expect(await getBookState('saved-progress')).toBeDefined();
        expect(await listCustomAssets()).toHaveLength(1);
      });

      // 2) Settings -> Device-Local App & Service Data reporting & confirmation-protected reset
      render(h(SettingsView, {}), settingsHost);
      await vi.waitFor(() => {
        expect(
          settingsHost.querySelector('[data-testid="app-service-data-section"]')
        ).not.toBeNull();
        // 'saved-progress' state + evicted 'unpinned-book' preserved in progressIndex = 2 entries
        expect(
          settingsHost.querySelector('[data-testid="service-data-progress"]')?.textContent
        ).toContain('2 book(s)');
        expect(
          settingsHost.querySelector('[data-testid="service-data-assets"]')?.textContent
        ).toContain('1 item(s)');
      });

      // Cancel preserves states & custom assets
      (
        settingsHost.querySelector('[data-testid="clear-service-data-btn"]') as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 15));
      expect(settingsHost.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
      (
        settingsHost.querySelector('[data-testid="confirm-dialog-cancel"]') as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 15));
      expect(await getBookState('saved-progress')).toBeDefined();
      expect(await listCustomAssets()).toHaveLength(1);

      // Confirm deletes states & custom assets while keeping pinned-book intact
      (
        settingsHost.querySelector('[data-testid="clear-service-data-btn"]') as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 15));
      (
        settingsHost.querySelector('[data-testid="confirm-dialog-confirm"]') as HTMLButtonElement
      ).click();
      await vi.waitFor(async () => {
        expect(await getBookState('saved-progress')).toBeUndefined();
        expect(await listCustomAssets()).toHaveLength(0);
        expect(await getBookMetadata('pinned-book')).toBeDefined();
      });
    } finally {
      estSpy.mockRestore();
      render(null, libHost);
      render(null, settingsHost);
      libHost.remove();
      settingsHost.remove();
    }
  });

  it('normalizes book lang for Russian hyphenation and closes topmost Reader overlays on popstate without leaving Reader', async () => {
    resetOverlayHistoryForTests();
    const origHash = window.location.hash;
    window.history.replaceState({}, '', '#/reader/back-stack-book');

    const meta = makeMeta({
      pathHash: 'back-stack-book',
      language: 'rus',
      coverAssetId: 'cov-1',
      chapterCount: 1,
      chapterWeights: [500],
    });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Chapter',
        html: '<p data-block="0">Текст на русском языке для проверки переносов.</p>',
        charCount: 50,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);
    await putAssetsBatch([
      {
        pathHash: meta.pathHash,
        assetId: 'cov-1',
        mimeType: 'image/png',
        blob: new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
        data: new Uint8Array([137, 80, 78, 71]).buffer,
      },
    ]);

    const origCreateObjUrl = URL.createObjectURL;
    const origRevokeObjUrl = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:mock-cover';
    URL.revokeObjectURL = () => {};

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
      await vi.waitFor(() => {
        const shellEl = host.querySelector('[data-testid="reader-view"]');
        expect(shellEl?.getAttribute('lang')).toBe('ru');
        expect(host.querySelector('[data-testid="reader-menu-btn"]')).not.toBeNull();
      });

      const shell = host.querySelector('[data-testid="reader-view"]') as HTMLElement;
      expect(shell.getAttribute('lang')).toBe('ru');

      // Open Side Drawer -> Book Properties -> Cover Lightbox
      (host.querySelector('[data-testid="reader-menu-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('[data-testid="reader-drawer"]')).not.toBeNull();

      (host.querySelector('[data-testid="toggle-info-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 30));
      expect(host.querySelector('[data-testid="reader-drawer"]')).toBeNull();
      expect(host.querySelector('[data-testid="book-info-panel"]')).not.toBeNull();

      (host.querySelector('[data-testid="properties-cover-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('[data-testid="cover-lightbox"]')).not.toBeNull();
      const lightboxDepth = window.history.state?.folioOverlayDepth;
      expect(lightboxDepth).toBe(2);

      // First Back swipe closes ONLY Cover Lightbox, keeping Book Properties open
      window.history.replaceState({ folioOverlayDepth: 1 }, '', '#/reader/back-stack-book');
      window.dispatchEvent(new PopStateEvent('popstate', { state: { folioOverlayDepth: 1 } }));
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('[data-testid="cover-lightbox"]')).toBeNull();
      expect(host.querySelector('[data-testid="book-info-panel"]')).not.toBeNull();

      // Second Back swipe closes Book Properties, keeping Reader open
      window.history.replaceState({}, '', '#/reader/back-stack-book');
      window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('[data-testid="book-info-panel"]')).toBeNull();
      expect(window.location.hash).toBe('#/reader/back-stack-book');
    } finally {
      render(null, host);
      host.remove();
      URL.createObjectURL = origCreateObjUrl;
      URL.revokeObjectURL = origRevokeObjUrl;
      resetOverlayHistoryForTests();
      window.history.replaceState({}, '', origHash || '#/');
    }
  });

  it('hides chapter header in fullscreen by default and respects Settings showHeaderInFullscreen + paragraphSpacing', async () => {
    const meta = makeMeta({ pathHash: 'header-fs-book', chapterCount: 1, chapterWeights: [500] });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Header Test Chapter',
        html: '<p data-block="0">First paragraph.</p><p data-block="1">Second paragraph.</p>',
        charCount: 40,
        cumulativeCharOffset: 0,
        blockCount: 2,
      },
    ]);

    const settingsHost = document.createElement('div');
    document.body.appendChild(settingsHost);
    const readerHost = document.createElement('div');
    document.body.appendChild(readerHost);

    try {
      render(h(SettingsView, {}), settingsHost);
      await new Promise((r) => setTimeout(r, 30));

      const headerToggle = settingsHost.querySelector(
        '[data-testid="settings-show-header-fullscreen"]'
      ) as HTMLInputElement;
      expect(headerToggle).not.toBeNull();
      expect(headerToggle.checked).toBe(false);

      const spacingSlider = settingsHost.querySelector(
        '[data-testid="typography-paragraph-spacing"]'
      ) as HTMLInputElement;
      expect(spacingSlider).not.toBeNull();
      expect(spacingSlider.value).toBe('0.2');
      spacingSlider.value = '0.45';
      spacingSlider.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(loadReaderSettings().typography.paragraphSpacing).toBe(0.45);

      const renderReader = (isFullscreen: boolean) =>
        render(
          h(ReaderView, {
            pathHash: meta.pathHash,
            themeMode: 'light',
            onCycleTheme: () => {},
            isFullscreen,
            onFullscreenChange: () => {},
          }),
          readerHost
        );

      // Non-fullscreen: header visible
      renderReader(false);
      await waitForReaderLoaded(readerHost);

      // Fullscreen with default showHeaderInFullscreen=false: header hidden
      renderReader(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(readerHost.querySelector('[data-testid="reader-compact-header"]')).toBeNull();

      // Enable showHeaderInFullscreen in SettingsView -> header appears in fullscreen
      headerToggle.checked = true;
      headerToggle.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      expect(loadReaderSettings().showHeaderInFullscreen).toBe(true);
      expect(readerHost.querySelector('[data-testid="reader-compact-header"]')).not.toBeNull();
    } finally {
      render(null, settingsHost);
      render(null, readerHost);
      settingsHost.remove();
      readerHost.remove();
    }
  });

  it('shows global drag-and-drop overlay on both Library and Reader without flicker and opens dropped books in Reader', async () => {
    const fb2A = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info>
    <author><first-name>Arthur</first-name><last-name>Clarke</last-name></author>
    <book-title>Dropped Book Alpha</book-title>
  </title-info></description>
  <body><section><title><p>Ch 1</p></title><p>Alpha dropped content.</p></section></body>
</FictionBook>`;
    const fb2B = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info>
    <author><first-name>Ursula</first-name><last-name>Le Guin</last-name></author>
    <book-title>Dropped Book Beta</book-title>
  </title-info></description>
  <body><section><title><p>Ch 1</p></title><p>Beta dropped content.</p></section></body>
</FictionBook>`;

    window.location.hash = '#/library';
    const host = document.createElement('div');
    document.body.appendChild(host);

    const makeDragEvent = (type: string, files: File[] = []) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        dataTransfer: unknown;
      };
      ev.dataTransfer = {
        types: ['Files'],
        files,
        dropEffect: 'none',
      };
      return ev;
    };

    try {
      render(h(App, { needRefresh: false }), host);
      // Wait until the Library has fully loaded (storage breakdown resolved,
      // so the cache-size label flips from '—' to a byte value) so App-level
      // drag listeners are registered before we dispatch events.
      await vi.waitFor(() => {
        const cacheSize = host.querySelector('[data-testid="book-cache-size"]');
        expect(cacheSize).not.toBeNull();
        expect(cacheSize!.textContent).not.toContain('—');
      });

      // Nested dragenter/dragleave on Library stays visible until final dragleave (no flicker).
      window.dispatchEvent(makeDragEvent('dragenter'));
      window.dispatchEvent(makeDragEvent('dragenter'));
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-dropzone"]')).not.toBeNull();
      });

      window.dispatchEvent(makeDragEvent('dragleave'));
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-dropzone"]')).not.toBeNull();
      });

      window.dispatchEvent(makeDragEvent('dragleave'));
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-dropzone"]')).toBeNull();
      });

      // Drop book Alpha while on Library -> opens directly in Reader.
      const fileA = new File([fb2A], 'Alpha.fb2', { type: 'application/xml' });
      window.dispatchEvent(makeDragEvent('drop', [fileA]));
      await vi.waitFor(
        () => {
          expect(window.location.hash.startsWith('#/reader/')).toBe(true);
          expect(host.querySelector('[data-testid="reader-view"]')).not.toBeNull();
        },
        { timeout: 5000, interval: 10 }
      );
      await waitForReaderLoaded(host);

      const hashAfterAlpha = window.location.hash;
      expect(hashAfterAlpha.startsWith('#/reader/')).toBe(true);
      expect(host.querySelector('[data-testid="book-dropzone"]')).toBeNull();

      // Drag over Reader -> global drop overlay activates over Reader too.
      window.dispatchEvent(makeDragEvent('dragenter'));
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-dropzone"]')).not.toBeNull();
      });

      // Drop book Beta directly onto Reader -> switches Reader to book Beta!
      const fileB = new File([fb2B], 'Beta.fb2', { type: 'application/xml' });
      window.dispatchEvent(makeDragEvent('drop', [fileB]));
      await vi.waitFor(
        () => {
          expect(window.location.hash).not.toBe(hashAfterAlpha);
        },
        { timeout: 5000, interval: 10 }
      );
      await waitForReaderLoaded(host);
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-dropzone"]')).toBeNull();
      });

      expect(window.location.hash.startsWith('#/reader/')).toBe(true);
      expect(window.location.hash).not.toBe(hashAfterAlpha);
      expect(host.querySelector('[data-testid="book-dropzone"]')).toBeNull();

      // Drag over Settings does NOT trigger the drop overlay.
      window.location.hash = '#/settings';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await new Promise((r) => setTimeout(r, 30));
      window.dispatchEvent(makeDragEvent('dragenter'));
      await new Promise((r) => setTimeout(r, 10));
      expect(host.querySelector('[data-testid="book-dropzone"]')).toBeNull();
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it('places desktop exit-fullscreen button in outer margin when gutter >= 190px and collapses to compact translucent × when narrow', async () => {
    expect(
      resolveDesktopExitFullscreenCompact({
        isMobileViewport: false,
        windowWidth: 1280,
        columnRight: 1020,
        desktopMaxWidthMode: 'custom',
        desktopMaxWidthPx: 760,
      })
    ).toBe(false);

    expect(
      resolveDesktopExitFullscreenCompact({
        isMobileViewport: false,
        windowWidth: 1280,
        columnRight: 1120,
        desktopMaxWidthMode: 'custom',
        desktopMaxWidthPx: 960,
      })
    ).toBe(true);

    expect(
      resolveDesktopExitFullscreenCompact({
        isMobileViewport: true,
        windowWidth: 390,
        columnRight: 390,
        desktopMaxWidthMode: 'auto',
        desktopMaxWidthPx: 760,
      })
    ).toBe(false);

    const meta = makeMeta({
      pathHash: 'desktop-exit-gutter-book',
      chapterCount: 1,
      chapterWeights: [600],
    });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Desktop Gutter Test',
        html: '<p data-block="0">Wide monitor reading test.</p>',
        charCount: 100,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const origInnerWidth = window.innerWidth;
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
      saveReaderSettings({
        ...loadReaderSettings(),
        readingMode: 'paginated',
        desktopMaxWidthMode: 'custom',
        desktopMaxWidthPx: 760,
      });

      render(
        h(ReaderView, {
          pathHash: meta.pathHash,
          themeMode: 'light',
          onCycleTheme: () => {},
          isFullscreen: true,
          onFullscreenChange: () => {},
        }),
        host
      );
      await new Promise((r) => setTimeout(r, 40));

      const wideBtn = host.querySelector(
        '[data-testid="exit-fullscreen-btn"]'
      ) as HTMLButtonElement;
      expect(wideBtn).not.toBeNull();
      expect(wideBtn.closest('.reader-article-frame')).toBeNull();
      expect(wideBtn.classList.contains('fullscreen-exit-pill-desktop')).toBe(true);
      expect(wideBtn.classList.contains('fullscreen-exit-pill-compact')).toBe(false);
      expect(wideBtn.getAttribute('data-compact')).toBe('false');
      expect(wideBtn.textContent?.trim()).toBe('Exit Fullscreen');

      // Full-width / narrow right gutter (< 190px) -> collapses to translucent compact × with accessible label
      saveReaderSettings({
        ...loadReaderSettings(),
        desktopMaxWidthMode: 'auto',
      });
      await new Promise((r) => setTimeout(r, 40));

      const compactBtn = host.querySelector(
        '[data-testid="exit-fullscreen-btn"]'
      ) as HTMLButtonElement;
      expect(compactBtn).not.toBeNull();
      expect(compactBtn.classList.contains('fullscreen-exit-pill-compact')).toBe(true);
      expect(compactBtn.getAttribute('data-compact')).toBe('true');
      expect(compactBtn.textContent?.trim()).toBe('×');
      expect(compactBtn.getAttribute('aria-label')).toBe('Exit Fullscreen');
      expect(compactBtn.getAttribute('title')).toBe('Exit Fullscreen');

      // Shrinking window width below threshold with custom width also collapses on resize
      saveReaderSettings({
        ...loadReaderSettings(),
        desktopMaxWidthMode: 'custom',
        desktopMaxWidthPx: 760,
      });
      Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true });
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 40));

      const resizedBtn = host.querySelector(
        '[data-testid="exit-fullscreen-btn"]'
      ) as HTMLButtonElement;
      expect(resizedBtn.classList.contains('fullscreen-exit-pill-compact')).toBe(true);
      expect(resizedBtn.textContent?.trim()).toBe('×');
    } finally {
      render(null, host);
      host.remove();
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
    }
  });
});
