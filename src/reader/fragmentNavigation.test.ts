import 'fake-indexeddb/auto';
import { h, render } from 'preact';
import { expect, it, vi } from 'vitest';
import { ReaderView } from '@/components/reader/ReaderView';
import { sanitizeEpubXhtml } from '@/parsers/epub/sanitizeXhtml';
import { parserVersion } from '@/parsers/core/parserVersion';
import {
  loadReaderSettings,
  putBookMetadata,
  putChaptersBatch,
  saveReaderSettings,
} from '@/storage';
import type { BookMetadata } from '@/types/book';
import { getDocumentScrollY, setDocumentScrollY } from './scrollChrome';

it.each(['paginated', 'chapter-scroll', 'continuous-scroll'] as const)(
  'positions two TOC fragments in one spine document, then falls back to its start (%s)',
  async (readingMode) => {
    const spineHrefs = ['intro.xhtml', 'part.xhtml'];
    const book: BookMetadata = {
      pathHash: `fragments-${readingMode}`,
      fileName: 'book.epub',
      relativePath: 'book.epub',
      format: 'epub',
      parserVersion: parserVersion('epub'),
      title: 'Book',
      authors: [],
      genres: [],
      isPinned: false,
      lastOpenedAt: 1,
      addedAt: 1,
      chapterCount: 2,
      totalChars: 200,
      fileSize: 1024,
      spineHrefs,
      chapterWeights: [100, 100],
      toc: ['early', 'late%3Asection', 'middle', 'missing'].map((anchorId) => ({
        id: `toc-${anchorId}`,
        title: anchorId,
        chapterIndex: 1,
        anchorId,
        children: [],
      })),
    };
    await putBookMetadata(book);
    // Repeat the IDs in the neighboring chapter to exercise scoped lookup in continuous mode.
    await putChaptersBatch(
      spineHrefs.map((chapterId, chapterIndex) => {
        const { html, charCount, blockCount } = sanitizeEpubXhtml(
          '<body><p>Start</p><h2 id="early">Early</h2><p>Middle <span id="late:section">Late</span> before <span id="middle">Target</span></p></body>',
          chapterId,
          book.pathHash
        );
        return {
          pathHash: book.pathHash,
          chapterIndex,
          chapterId,
          html,
          charCount,
          blockCount,
          title: chapterId,
          cumulativeCharOffset: chapterIndex * 100,
        };
      })
    );

    const previousSettings = loadReaderSettings();
    saveReaderSettings({ ...previousSettings, readingMode });
    const host = document.body.appendChild(document.createElement('div'));
    const width = 400,
      stride = width + 32,
      chapterHeight = 1800;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList.contains('paginated-stage')) return new DOMRect(0, 0, width, 500);
      const columns = this.closest<HTMLElement>('.paginated-columns');
      const tx = Number(columns?.style.transform.match(/translate3d\((-?\d+)px/)?.[1] ?? 0);
      const section = this.closest<HTMLElement>('[data-continuous-chapter]');
      const chapterTop =
        Number(section?.dataset.continuousChapter ?? 0) * chapterHeight - getDocumentScrollY();
      const index =
        this.id === 'early' ? 1 : this.id === 'late:section' ? 3 : this.id === 'middle' ? 2 : 0;
      if (this.classList.contains('paginated-prose'))
        return new DOMRect(tx, 0, 4 * stride + width, 500);
      return columns
        ? new DOMRect(tx + index * stride, this.id === 'middle' ? 250 : 0, width, 20)
        : new DOMRect(0, chapterTop + index * 400, width, this === section ? chapterHeight : 20);
    });
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
      this: HTMLElement
    ) {
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    });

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
      for (const [row, page] of [1, 3, 2, 0].entries()) {
        const toggle = await vi.waitFor(() => {
          const button = host.querySelector<HTMLButtonElement>('[data-testid="toggle-toc-btn"]');
          expect(button).not.toBeNull();
          return button!;
        });
        toggle.click();
        const item = await vi.waitFor(() => {
          const button = host.querySelectorAll<HTMLButtonElement>('.toc-item-btn')[row];
          expect(button).toBeDefined();
          return button!;
        });
        item.click();
        await vi.waitFor(() => {
          if (readingMode === 'paginated') {
            if (page === 2) {
              const paragraph = host.querySelector('#middle')?.closest('p');
              expect(paragraph?.classList.contains('column-continuation')).toBe(true);
              expect(paragraph?.querySelector('[hidden]')?.textContent).toContain('Middle');
              return;
            }
            expect(host.querySelector('.paginated-prose [hidden]')).toBeNull();
            expect(host.querySelector<HTMLElement>('.paginated-columns')?.style.transform).toBe(
              `translate3d(-${stride * page}px, 0px, 0)`
            );
          } else {
            const start = readingMode === 'continuous-scroll' ? chapterHeight : 0;
            const targetTop = start + page * 400 - getDocumentScrollY();
            if (page === 0) expect(targetTop).toBe(0);
            else {
              expect(targetTop).toBeGreaterThanOrEqual(0);
              expect(targetTop).toBeLessThan(32);
            }
          }
        });
      }
    } finally {
      render(null, host);
      host.remove();
      vi.restoreAllMocks();
      setDocumentScrollY(0);
      saveReaderSettings(previousSettings);
    }
  }
);
