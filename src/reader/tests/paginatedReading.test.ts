import { h, render } from 'preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/App';
import { PaginatedView } from '@/components/reader/PaginatedView';
import {
  loadReaderSettings,
  putBookMetadata,
  putChaptersBatch,
  putFootnotesBatch,
  saveReaderSettings,
} from '@/storage';
import type { ChapterRecord } from '@/types/book';
import { buildAnchorFromBlock } from '@/reader/anchor';
import { buildChapterMetrics } from '@/reader/chapterMetrics';
import { makeMeta, waitForReaderLoaded, resetReaderTestState } from './readerFixtures';

async function checkDesktopClickZones(
  host: HTMLElement,
  stage: HTMLElement,
  getTx: () => string,
  onOpenFootnote: ReturnType<typeof vi.fn>
) {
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
}

describe('paginated reading', () => {
  beforeEach(resetReaderTestState);

  it('supports desktop wheel paging over the page and its margins, and left/right 30% click zones', async () => {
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
          readerShellRef: { current: host },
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

      // The stage and outer shell share the same 280ms cooldown.
      stage.dispatchEvent(
        new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true })
      );
      nowMs += 80;
      host.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(getTx()).toContain('translate3d(-792px');

      // Both blank side margins target the outer reader shell directly.
      nowMs += 300;
      const marginWheel = (deltaY: number) =>
        new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true });
      const zoom = marginWheel(100);
      // Happy DOM's WheelEvent constructor does not initialize mouse modifiers.
      Object.defineProperty(zoom, 'ctrlKey', { value: true });
      expect(host.dispatchEvent(zoom)).toBe(true);

      const innerShell = host.querySelector('[data-testid="paginated-reader"]')!;
      expect(innerShell.dispatchEvent(marginWheel(100))).toBe(true);
      expect(host.dispatchEvent(marginWheel(100))).toBe(false);
      await vi.waitFor(() => expect(getTx()).toContain('translate3d(-1584px'));

      nowMs += 300;
      expect(host.dispatchEvent(marginWheel(-100))).toBe(false);
      await vi.waitFor(() => expect(getTx()).toContain('translate3d(-792px'));

      await checkDesktopClickZones(host, stage, getTx, onOpenFootnote);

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
});
