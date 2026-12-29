import { h, render } from 'preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChapterScrollView } from '@/components/reader/ChapterScrollView';
import { ContinuousScrollView } from '@/components/reader/ContinuousScrollView';
import { ReaderView } from '@/components/reader/ReaderView';
import {
  DEFAULT_TAP_ZONES,
  loadReaderSettings,
  putBookMetadata,
  putChaptersBatch,
  saveReaderSettings,
} from '@/storage';
import type { BookMetadata, ChapterRecord } from '@/types/book';
import { buildChapterMetrics } from '@/reader/chapterMetrics';
import { computeNextHeaderOffset } from '@/reader/scrollChrome';
import { getVisibleReadingRect, resolveTapZoneFromPoint } from '@/reader/tapZones';
import { LONG_PRESS_DURATION_MS, selectWordAtPoint } from '@/reader/useTouchLongPressSelection';
import {
  makeMeta,
  renderLightReader,
  waitForReaderLoaded,
  mockMobileChromeHeights,
  renderAppShell,
  resetReaderTestState,
} from './readerFixtures';

async function checkChapterScrollTapZones(
  meta: BookMetadata,
  chapters: ChapterRecord[],
  metrics: ReturnType<typeof buildChapterMetrics>
) {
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
}

describe('mobile reading', () => {
  beforeEach(resetReaderTestState);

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

    const chromeHeights = mockMobileChromeHeights(26, 76);
    const listen = vi.spyOn(window, 'addEventListener');
    const host = document.body.appendChild(document.createElement('div'));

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
          expect(host.querySelector('[data-testid="chapter-scroll-reader"]')).not.toBeNull();
          // Preact runs the listener's effect after committing the scroller DOM.
          expect(listen).toHaveBeenCalledWith('scroll', expect.any(Function), { passive: true });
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
      listen.mockRestore();
      chromeHeights.mockRestore();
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

    try {
      await checkChapterScrollTapZones(meta, chapters, metrics);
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
      }
    } finally {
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
      // With the default tap zones, both scrolling modes can exit fullscreen by tapping.
      for (const readingMode of ['chapter-scroll', 'continuous-scroll'] as const) {
        saveReaderSettings({ ...loadReaderSettings(), readingMode, enableTapZones: true });
        renderLightReader(host, meta.pathHash, true);
        await waitForReaderLoaded(host);
        expect(host.querySelector('[data-testid="exit-fullscreen-btn"]')).toBeNull();
        render(null, host);
      }

      // Remove toggleChrome from all tap zones -> shown inside .reader-article-frame right after compact header
      saveReaderSettings({
        ...loadReaderSettings(),
        readingMode: 'chapter-scroll',
        tapZones: {
          ...DEFAULT_TAP_ZONES,
          middleCenter: 'nextPage',
          bottomCenter: 'nextPage',
        },
      });
      renderLightReader(host, meta.pathHash, true);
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

    const chromeHeights = mockMobileChromeHeights(26, 96);
    const listen = vi.spyOn(window, 'addEventListener');
    const host = document.body.appendChild(document.createElement('div'));

    try {
      const appShell = renderAppShell(host);
      // The document-scroll class only appears once the book metadata has
      // loaded from IndexedDB (isDocumentScroll requires a loaded book), so
      // wait for it instead of a fixed sleep that races on slow CI runners.
      await vi.waitFor(
        () => {
          expect(appShell.classList.contains('app-shell-document-scroll')).toBe(true);
          expect(appShell.classList.contains('app-shell-collapsible')).toBe(true);
          expect(host.querySelector('[data-testid="chapter-scroll-reader"]')).not.toBeNull();
          expect(listen).toHaveBeenCalledWith('scroll', expect.any(Function), { passive: true });
          expect(appShell.style.getPropertyValue('--doc-chrome-h')).toBe('26px');
          expect(appShell.style.getPropertyValue('--mobile-bottom-h')).toBe('96px');
        },
        { timeout: 5000, interval: 20 }
      );
      // Unified bottom app bar is hidden in Reader view; compact header fixed at top (26px) + retractable bottom bar chrome (96px).
      expect(host.querySelector('[data-testid="app-bottom-bar"]')).toBeNull();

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
      listen.mockRestore();
      chromeHeights.mockRestore();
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

    const chromeHeights = mockMobileChromeHeights(240, 90);
    const listen = vi.spyOn(window, 'addEventListener');
    const host = document.body.appendChild(document.createElement('div'));

    try {
      const appShell = renderAppShell(host);
      // The chrome metrics land as soon as the book (and its header/bottom
      // bars) render, which can beat the async chapter load that mounts the
      // scroller — wait for both so slow CI does not query a null scroller.
      await vi.waitFor(
        () => {
          expect(appShell.style.getPropertyValue('--doc-chrome-h')).toBe('240px');
          expect(appShell.style.getPropertyValue('--mobile-bottom-h')).toBe('90px');
          expect(host.querySelector('[data-testid="chapter-scroll-reader"]')).not.toBeNull();
          expect(listen).toHaveBeenCalledWith('scroll', expect.any(Function), { passive: true });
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

      async function exitFullscreen(scroller: HTMLElement) {
        scroller.dispatchEvent(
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
      }

      // Exit fullscreen via middleCenter tap -> resets bottom offset and reveals bottom bar immediately
      const scrollerFs = host.querySelector('[data-testid="chapter-scroll-reader"]') as HTMLElement;
      scrollerFs.getBoundingClientRect = () =>
        ({ left: 0, top: 40, width: 390, height: 560, right: 390, bottom: 600 }) as DOMRect;
      await exitFullscreen(scrollerFs);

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
      await exitFullscreen(scrollerFs2);
    } finally {
      document.documentElement.scrollTop = 0;
      render(null, host);
      host.remove();
      window.location.hash = origHash;
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true });
      listen.mockRestore();
      chromeHeights.mockRestore();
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
});
