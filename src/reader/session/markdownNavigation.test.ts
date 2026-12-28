import 'fake-indexeddb/auto';
import { h, render } from 'preact';
import { expect, it, vi } from 'vitest';
import { ReaderView } from '@/components/reader/ReaderView';
import { parserVersion } from '@/parsers/core/parserVersion';
import {
  loadReaderSettings,
  putBookMetadata,
  putChaptersBatch,
  saveReaderSettings,
} from '@/storage';
import type { BookMetadata } from '@/types/book';
import { getDocumentScrollY, setDocumentScrollY } from '../scrollChrome';

it('opens Markdown in continuous mode and follows links to nested headings outside the mounted window', async () => {
  const contents = 'md-heading-contents';
  const detail = 'md-heading-детали';
  const chapterHeight = 1200;
  const headingOffset = 240;
  const book: BookMetadata = {
    pathHash: 'markdown-navigation',
    fileName: 'book.md',
    relativePath: 'book.md',
    format: 'md',
    parserVersion: parserVersion('md'),
    title: 'Book',
    authors: [],
    genres: [],
    isPinned: false,
    lastOpenedAt: 1,
    addedAt: 1,
    chapterCount: 4,
    totalChars: 400,
    fileSize: 1024,
    chapterWeights: [100, 100, 100, 100],
    toc: [
      {
        id: contents,
        title: 'Contents',
        chapterIndex: 0,
        anchorId: contents,
        children: [
          { id: detail, title: 'Детали', chapterIndex: 3, anchorId: detail, children: [] },
        ],
      },
    ],
  };
  const fragments = [
    `<h1 id="${contents}" data-block="0">Contents</h1><pre tabindex="0" data-block="1"><code>Example</code></pre><p data-block="2"><a href="#${encodeURIComponent(detail)}" data-md-chapter="3">Details</a></p><div class="markdown-diagram-scroll" tabindex="0" data-block="3"><img alt="Mermaid"></div>`,
    '<p data-block="0">Body 1</p>',
    '<p data-block="0">Body 2</p>',
    `<h2 id="${detail}" data-block="0">Детали</h2><p data-block="1">Body 3</p>`,
  ];
  await putBookMetadata(book);
  await putChaptersBatch(
    fragments.map((html, chapterIndex) => ({
      pathHash: book.pathHash,
      chapterId: `ch-${chapterIndex}`,
      chapterIndex,
      title: `Chapter ${chapterIndex}`,
      html,
      charCount: 100,
      blockCount: [4, 1, 1, 2][chapterIndex]!,
      cumulativeCharOffset: chapterIndex * 100,
    }))
  );

  const previousSettings = loadReaderSettings();
  saveReaderSettings({ ...previousSettings, readingMode: 'paginated' });
  const host = document.body.appendChild(document.createElement('div'));
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    const section = this.closest<HTMLElement>('[data-continuous-chapter]');
    if (!section) return new DOMRect();
    const top = Number(section.dataset.continuousChapter) * chapterHeight - getDocumentScrollY();
    const offset = this.id === detail ? headingOffset : 0;
    return new DOMRect(0, top + offset, 400, this === section ? chapterHeight : 20);
  });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
    this: HTMLElement
  ) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });

  const button = (testId: string) =>
    host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
  const expectDetail = () => {
    const heading = host.querySelector(`.markdown-body [id="${detail}"]`);
    expect(heading).not.toBeNull();
    const top = heading!.getBoundingClientRect().top;
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top).toBeLessThan(32);
  };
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
    const link = await vi.waitFor(() => {
      const link = host.querySelector('.markdown-body a[data-md-chapter="3"]');
      expect(link).not.toBeNull();
      return link!;
    });
    expect(button('continuous-scroll-reader')).not.toBeNull();
    expect(host.querySelector(`[id="${detail}"]`)).toBeNull();
    for (const selector of ['pre', '.markdown-diagram-scroll']) {
      const horizontalKey = new KeyboardEvent('keydown', {
        key: 'ArrowRight',
        bubbles: true,
        cancelable: true,
      });
      host.querySelector(`.markdown-body ${selector}`)!.dispatchEvent(horizontalKey);
      expect(horizontalKey.defaultPrevented).toBe(false);
    }
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(expectDetail);

    button('reader-menu-btn').click();
    await vi.waitFor(() => expect(button('drawer-font-inc-btn')).not.toBeNull());
    expect(button('reading-mode-select')).toBeNull();
    expect(button('page-animation-select')).toBeNull();
    button('reader-drawer').querySelector<HTMLButtonElement>('button[aria-label]')!.click();

    button('toggle-toc-btn').click();
    await vi.waitFor(() =>
      expect(host.querySelector('.toc-list-nested .toc-item-title')?.textContent).toBe('Детали')
    );
    host.querySelector<HTMLButtonElement>('.toc-list .toc-item-btn')!.click();
    await vi.waitFor(() => expect(getDocumentScrollY()).toBe(0));
    button('toggle-toc-btn').click();
    await vi.waitFor(() => expect(button('toc-expand-all-btn')).not.toBeNull());
    button('toc-expand-all-btn').click();
    await vi.waitFor(() => {
      expect(host.querySelector('.toc-list-nested .toc-item-title')?.textContent).toBe('Детали');
    });
    host.querySelector<HTMLButtonElement>('.toc-list-nested .toc-item-btn')!.click();
    await vi.waitFor(expectDetail);
    expect(loadReaderSettings().readingMode).toBe('paginated');
  } finally {
    render(null, host);
    host.remove();
    vi.restoreAllMocks();
    setDocumentScrollY(0);
    saveReaderSettings(previousSettings);
  }
});
