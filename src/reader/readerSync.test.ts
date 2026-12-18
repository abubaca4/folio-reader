import 'fake-indexeddb/auto';
import { h, render } from 'preact';
import { expect, it, vi } from 'vitest';
import { ReaderView } from '@/components/reader/ReaderView';
import { BookParseError } from '@/parsers/bookParseError';
import { PARSER_VERSION } from '@/parsers';
import {
  getBookState,
  loadReaderSettings,
  putBookMetadata,
  putBookState,
  saveReaderSettings,
} from '@/storage';
import { configureCloudSyncEngine, resetCloudSyncEngineForTests } from '@/sync';
import type { BookMetadata, ChapterRecord } from '@/types/book';
import * as chapterLoader from './chapterLoader';

it('continues reading a cached chapter when the updated edition fails to parse', async () => {
  const book: BookMetadata = {
    pathHash: 'reader-cached-edition',
    relativePath: 'book.fb2',
    fileName: 'book.fb2',
    format: 'fb2',
    parserVersion: PARSER_VERSION,
    title: 'Book',
    authors: [],
    genres: [],
    isPinned: true,
    addedAt: 1,
    lastOpenedAt: 1,
    chapterCount: 1,
    chapterWeights: [100],
    chapterIds: ['chapter'],
    totalChars: 100,
    fileSize: 1024,
    toc: [],
  };
  await putBookMetadata(book);
  vi.spyOn(chapterLoader, 'loadBookChapter').mockResolvedValue({
    pathHash: book.pathHash,
    chapterIndex: 0,
    chapterId: 'chapter',
    title: 'Chapter',
    html: '<p data-block="0">Cached chapter text</p>',
    charCount: 100,
    cumulativeCharOffset: 0,
    blockCount: 1,
  });
  const engine = configureCloudSyncEngine({ getSyncProvider: () => null });
  vi.spyOn(engine, 'checkRemoteBookUpdate').mockRejectedValue(
    new BookParseError(book.fileName, 'Malformed edition')
  );
  const host = document.body.appendChild(document.createElement('div'));
  try {
    render(
      h(ReaderView, {
        pathHash: book.pathHash,
        themeMode: 'light',
        onCycleTheme: vi.fn(),
        isFullscreen: false,
        onFullscreenChange: vi.fn(),
      }),
      host
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="reader-toast"]')?.textContent).toContain(
        'new edition'
      );
      expect(host.querySelector('.reader-prose')?.textContent).toContain('Cached chapter text');
    });
  } finally {
    render(null, host);
    host.remove();
    resetCloudSyncEngineForTests();
    vi.restoreAllMocks();
  }
});

it.each(['paginated', 'chapter-scroll', 'continuous-scroll'] as const)(
  'flushes after the destination is persisted and flushes once on close (%s)',
  async (readingMode) => {
    const book: BookMetadata = {
      pathHash: `chapter-sync-${readingMode}`,
      relativePath: 'book.fb2',
      fileName: 'book.fb2',
      format: 'fb2',
      parserVersion: PARSER_VERSION,
      title: 'Book',
      authors: [],
      genres: [],
      isPinned: false,
      addedAt: 1,
      lastOpenedAt: 1,
      chapterCount: 2,
      chapterWeights: [100, 100],
      chapterIds: ['chapter-0', 'chapter-1'],
      totalChars: 200,
      fileSize: 1024,
      toc: [],
    };
    const chapters: ChapterRecord[] = [0, 1].map((chapterIndex) => ({
      pathHash: book.pathHash,
      chapterIndex,
      chapterId: `chapter-${chapterIndex}`,
      title: `Chapter ${chapterIndex}`,
      html: `<p data-block="0">Text ${chapterIndex}</p>`,
      charCount: 100,
      cumulativeCharOffset: chapterIndex * 100,
      blockCount: 1,
    }));
    await putBookMetadata(book);
    await putBookState({
      pathHash: book.pathHash,
      updatedAt: 1,
      percent: 0,
      anchor: {
        chapterId: 'chapter-0',
        chapterIndex: 0,
        blockIndex: 0,
        charOffset: 0,
        contextBefore: '',
        contextAfter: 'Text 0',
        globalPercent: 0,
        updatedAt: 1,
      },
    });
    const settings = loadReaderSettings();
    saveReaderSettings({ ...settings, readingMode });

    let releaseChapter!: (chapter: ChapterRecord) => void;
    const delayedChapter = new Promise<ChapterRecord>((resolve) => {
      releaseChapter = resolve;
    });
    vi.spyOn(chapterLoader, 'loadBookChapter').mockImplementation(async (_book, index) =>
      index === 0 ? chapters[0] : delayedChapter
    );
    const engine = configureCloudSyncEngine({ getSyncProvider: () => null });
    const cleanResult = {
      outcome: 'noop-clean' as const,
      lastSyncAt: null,
      syncedBooks: 0,
      pulledBooks: 0,
      conflicts: 0,
    };
    const persistedChapters: (number | undefined)[] = [];
    const chapterFlush = vi.spyOn(engine, 'flushIfDirtyThrottled').mockImplementation(async () => {
      persistedChapters.push((await getBookState(book.pathHash))?.anchor?.chapterIndex);
      return cleanResult;
    });
    const closeFlush = vi.spyOn(engine, 'flushIfDirty').mockResolvedValue(cleanResult);
    let releaseQueue!: () => void;
    const delayedQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    const host = document.body.appendChild(document.createElement('div'));
    try {
      render(
        h(ReaderView, {
          pathHash: book.pathHash,
          themeMode: 'light',
          onCycleTheme: vi.fn(),
          isFullscreen: false,
          onFullscreenChange: vi.fn(),
        }),
        host
      );
      await vi.waitFor(() =>
        expect(host.querySelector('.reader-prose')?.textContent).toContain('Text 0')
      );
      host.querySelector<HTMLButtonElement>('[data-testid="reader-menu-btn"]')!.click();
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="next-chapter-btn"]')).not.toBeNull()
      );
      host.querySelector<HTMLButtonElement>('[data-testid="next-chapter-btn"]')!.click();
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="reader-drawer"]')).toBeNull()
      );
      expect(chapterFlush).not.toHaveBeenCalled();
      expect((await getBookState(book.pathHash))?.anchor?.chapterIndex).toBe(0);

      releaseChapter(chapters[1]!);
      await vi.waitFor(() => expect(persistedChapters).toEqual([1]));
      expect(chapterFlush).toHaveBeenCalledWith(30_000);

      const markDirty = vi
        .spyOn(engine, 'markBookStateDirty')
        .mockImplementationOnce(() => delayedQueue);
      host.querySelector<HTMLButtonElement>('[data-testid="reader-menu-btn"]')!.click();
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="prev-chapter-btn"]')).not.toBeNull()
      );
      host.querySelector<HTMLButtonElement>('[data-testid="prev-chapter-btn"]')!.click();
      await vi.waitFor(() => expect(markDirty).toHaveBeenCalledWith(book.pathHash));

      render(null, host);
      expect((await getBookState(book.pathHash))?.anchor?.chapterIndex).toBe(0);
      expect(closeFlush).not.toHaveBeenCalled();
      releaseQueue();
      await vi.waitFor(() => expect(closeFlush).toHaveBeenCalledTimes(1));
      expect(chapterFlush).toHaveBeenCalledTimes(1);
    } finally {
      releaseQueue();
      render(null, host);
      host.remove();
      resetCloudSyncEngineForTests();
      vi.restoreAllMocks();
      saveReaderSettings(settings);
    }
  }
);
