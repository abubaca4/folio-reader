import 'fake-indexeddb/auto';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, it, vi } from 'vitest';
import { App } from '@/App';
import { ReaderView } from '@/components/reader/ReaderView';
import { BookParseError } from '@/parsers/import/bookParseError';
import { UnsupportedFormatError } from '@/parsers/import/unsupportedFormatError';
import * as cachedBook from '@/parsers/refresh/cachedBook';
import * as parserClient from '@/parsers/refresh/translateTextState';
import { parserVersion } from '@/parsers/core/parserVersion';
import { nodeCompute } from '@/platform/tests/nodePlatform';
import {
  getBookState,
  getBookMetadata,
  getFolioDB,
  getPersistedProgressIndex,
  loadReaderSettings,
  putBookMetadata,
  putBookState,
  putChaptersBatch,
  saveReaderSettings,
} from '@/storage';
import { CacheManager } from '@/storage/cacheManager';
import {
  configureCloudSyncEngine,
  PROGRESS_INDEX_PATH,
  resetCloudSyncEngineForTests,
} from '@/sync';
import { createMemorySyncProvider } from '@/sync/tests/engine/fixtures';
import type { BookMetadata, ChapterRecord } from '@/types/book';
import * as chapterLoader from './chapterLoader';

function mountReader(book: BookMetadata, host: HTMLElement) {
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
}

it('records an explicit open and keeps its date through resume, repair and page reload', async () => {
  const book: BookMetadata = {
    pathHash: 'recent-open-session',
    relativePath: 'local/resume.fb2',
    fileName: 'resume.fb2',
    format: 'fb2',
    parserVersion: parserVersion('fb2'),
    title: 'Resume',
    authors: [],
    genres: [],
    isPinned: false,
    addedAt: 1,
    lastOpenedAt: 10,
    chapterCount: 1,
    chapterWeights: [100],
    chapterIds: ['chapter'],
    totalChars: 100,
    fileSize: 1024,
    toc: [],
  };
  await putBookMetadata(book);
  await putChaptersBatch([
    {
      pathHash: book.pathHash,
      chapterIndex: 0,
      chapterId: 'chapter',
      title: 'Chapter',
      html: '<p data-block="0">Resume chapter text</p>',
      charCount: 100,
      cumulativeCharOffset: 0,
      blockCount: 1,
    },
  ]);
  const originalUrl = window.location.href;
  const touch = vi.spyOn(CacheManager.prototype, 'touchBookOpened');
  const loadChapter = vi.spyOn(chapterLoader, 'loadBookChapter');
  const host = document.body.appendChild(document.createElement('div'));
  const standaloneBookKey = 'folio-reader-standalone-book-v1';
  window.localStorage.setItem(standaloneBookKey, book.pathHash);
  let releaseChapter!: () => void;
  try {
    const matchMedia = window.matchMedia.bind(window);
    const standaloneQuery = matchMedia('(display-mode: standalone)');
    vi.spyOn(standaloneQuery, 'matches', 'get').mockReturnValue(true);
    const displayMode = vi
      .spyOn(window, 'matchMedia')
      .mockImplementation((query) =>
        query === '(display-mode: standalone)' ? standaloneQuery : matchMedia(query)
      );
    window.history.replaceState(null, '', '/folio/');
    render(h(App, { needRefresh: false }), host);
    await vi.waitFor(() =>
      expect(host.querySelector('.reader-prose')?.textContent).toContain('Resume chapter text')
    );
    expect(touch).not.toHaveBeenCalled();

    window.location.hash = '#/library';
    const row = await vi.waitFor(() => {
      const item = host.querySelector<HTMLElement>('[data-testid="book-row-recent-open-session"]');
      expect(item).not.toBeNull();
      return item!;
    });
    const pendingChapter = new Promise<void>((resolve) => {
      releaseChapter = resolve;
    });
    loadChapter.mockImplementationOnce(async () => {
      await pendingChapter;
      return undefined;
    });
    row.click();
    const explicitOpen = await vi.waitFor(async () => {
      const current = await getBookMetadata(book.pathHash);
      expect(current?.lastOpenedAt).toBeGreaterThan(book.lastOpenedAt);
      expect(await getPersistedProgressIndex()).toContainEqual(
        expect.objectContaining({
          bookId: current?.syncBookId,
          lastOpenedAt: current?.lastOpenedAt,
        })
      );
      return current!.lastOpenedAt;
    });
    releaseChapter();
    await vi.waitFor(() => {
      expect(loadChapter).toHaveBeenCalledTimes(3);
      expect(host.querySelector('.reader-prose')?.textContent).toContain('Resume chapter text');
    });
    expect(touch).toHaveBeenCalledOnce();
    expect((await getBookMetadata(book.pathHash))?.lastOpenedAt).toBe(explicitOpen);

    await act(() => render(null, host));
    displayMode.mockRestore();
    vi.spyOn(window.performance, 'getEntriesByType').mockReturnValue([
      { type: 'reload' } as PerformanceNavigationTiming,
    ]);
    render(h(App, { needRefresh: false }), host);
    await vi.waitFor(() =>
      expect(host.querySelector('.reader-prose')?.textContent).toContain('Resume chapter text')
    );
    expect(touch).toHaveBeenCalledOnce();
    expect((await getBookMetadata(book.pathHash))?.lastOpenedAt).toBe(explicitOpen);
  } finally {
    releaseChapter?.();
    await act(() => render(null, host));
    host.remove();
    window.localStorage.removeItem(standaloneBookKey);
    window.history.replaceState(null, '', originalUrl);
    resetCloudSyncEngineForTests();
    vi.restoreAllMocks();
  }
});

const readerEdition: BookMetadata = {
  pathHash: 'reader-cached-edition',
  relativePath: 'book.fb2',
  fileName: 'book.fb2',
  format: 'fb2',
  parserVersion: parserVersion('fb2'),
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
const wordError = new UnsupportedFormatError('Microsoft Word 6/95');
const wordDiagnostic = 'Microsoft Word 6/95 is not yet supported.';

it('adopts a cloud chapter on a periodic tick and stops polling after closing', async () => {
  const book: BookMetadata = {
    ...readerEdition,
    pathHash: 'reader-cloud-poll',
    syncBookId: 'reader-cloud-book',
    contentHash: 'reader-cloud-edition',
    chapterCount: 2,
    chapterWeights: [100, 100],
    chapterIds: ['local', 'remote'],
    totalChars: 200,
  };
  await putBookMetadata(book);
  await putChaptersBatch(
    book.chapterIds!.map((chapterId, chapterIndex) => ({
      pathHash: book.pathHash,
      chapterId,
      chapterIndex,
      title: chapterId,
      html: `<p data-block="0">Read ${chapterId} chapter</p>`,
      charCount: 100,
      cumulativeCharOffset: chapterIndex * 100,
      blockCount: 1,
    }))
  );
  await putBookState({ pathHash: book.pathHash, updatedAt: 1, percent: 0 });
  const provider = createMemorySyncProvider();
  const interval = 60_000;
  const options = {
    getSyncProvider: () => provider,
    compute: nodeCompute,
    syncIntervalMs: interval,
  };
  const startingEngine = configureCloudSyncEngine(options);
  const open = vi.spyOn(startingEngine, 'pullOpenedBookState');
  const host = document.body.appendChild(document.createElement('div'));
  let releaseRead!: () => void;
  const heldRead = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  try {
    mountReader(book, host);
    await vi.waitFor(() => {
      expect(host.querySelector('.reader-prose')?.textContent).toContain('Read local chapter');
      expect(open).toHaveBeenCalledOnce();
    });
    await open.mock.results[0]!.value;
    const [base] = await startingEngine.readRemoteProgressIndex(provider);
    const anchor = {
      chapterId: 'remote',
      chapterIndex: 1,
      blockIndex: 0,
      charOffset: 0,
      contextBefore: '',
      contextAfter: 'Read remote chapter',
      globalPercent: 50,
      updatedAt: Date.now() + 1,
    };
    await startingEngine.writeRemoteProgressIndex(provider, [
      { ...base!, p: 50, anchor, stateUpdatedAt: anchor.updatedAt },
    ]);
    const readFile = provider.readSyncFile.bind(provider);
    const read = vi.spyOn(provider, 'readSyncFile').mockImplementationOnce(async (path) => {
      await heldRead;
      return readFile(path);
    });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    startingEngine.startLifecycleListeners();
    await vi.advanceTimersByTimeAsync(interval);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());

    // The superseded engine must leave the cloud advance for the mounted reader's new engine.
    const engine = configureCloudSyncEngine(options);
    engine.startLifecycleListeners();
    releaseRead();
    await vi.waitFor(() => expect(startingEngine.getStatus().isSyncing).toBe(false));
    expect(await getBookState(book.pathHash)).toMatchObject({ updatedAt: 1, percent: 0 });
    read.mockClear();
    await vi.advanceTimersByTimeAsync(interval);
    await vi.waitFor(() =>
      expect(host.querySelector('.reader-prose')?.textContent).toContain('Read remote chapter')
    );
    expect(await getBookState(book.pathHash)).toMatchObject({ anchor });
    expect(read.mock.calls).toEqual([[PROGRESS_INDEX_PATH]]);

    await act(() => render(null, host));
    await vi.advanceTimersByTimeAsync(interval);
    expect(read).toHaveBeenCalledOnce();
  } finally {
    releaseRead();
    await act(() => render(null, host));
    host.remove();
    resetCloudSyncEngineForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it.each([
  [new BookParseError(readerEdition.fileName, 'Malformed edition'), 'new edition'],
  [new BookParseError(readerEdition.fileName, wordError), wordDiagnostic],
  [wordError, wordDiagnostic],
])(
  'continues reading a cached chapter when the updated edition fails: %s',
  async (error, message) => {
    const book = readerEdition;
    await putBookMetadata(book);
    await putChaptersBatch([
      {
        pathHash: book.pathHash,
        chapterIndex: 0,
        chapterId: 'chapter',
        title: 'Chapter',
        html: '<p data-block="0">Cached chapter text</p>',
        charCount: 100,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);
    const engine = configureCloudSyncEngine({ getSyncProvider: () => null });
    vi.spyOn(engine, 'checkRemoteBookUpdate').mockRejectedValue(error);
    const host = document.body.appendChild(document.createElement('div'));
    try {
      mountReader(book, host);
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="reader-toast"]')?.textContent).toContain(message);
        expect(host.querySelector('.reader-prose')?.textContent).toContain('Cached chapter text');
      });
    } finally {
      await act(() => render(null, host));
      host.remove();
      resetCloudSyncEngineForTests();
      vi.restoreAllMocks();
    }
  }
);

it.each([
  [new BookParseError(readerEdition.fileName, wordError), wordDiagnostic],
  [
    new DOMException('Storage transaction ended', 'AbortError'),
    'AbortError: Storage transaction ended',
  ],
] as const)('shows a reader open banner for %s', async (error, message) => {
  const book = { ...readerEdition, pathHash: 'reader-failed-open' };
  await putBookMetadata(book);
  const refresh = vi.spyOn(cachedBook, 'ensureLatestParserVersion').mockRejectedValue(error);
  const host = document.body.appendChild(document.createElement('div'));
  try {
    mountReader(book, host);
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe(message));
  } finally {
    await act(() => render(null, host));
    host.remove();
    refresh.mockRestore();
  }
});

it('opens the winning edition if a timed-out update publishes while translation is pending', async () => {
  const book: BookMetadata = {
    pathHash: 'reader-published-during-open',
    relativePath: 'book.txt',
    fileName: 'book.txt',
    format: 'txt',
    parserVersion: parserVersion('txt') - 1,
    cacheGeneration: 'retained',
    title: 'Retained',
    authors: [],
    genres: [],
    isPinned: false,
    addedAt: 1,
    lastOpenedAt: 1,
    chapterCount: 1,
    chapterWeights: [100],
    chapterIds: ['chapter'],
    totalChars: 100,
    fileSize: 1024,
    toc: [],
  };
  const chapter: ChapterRecord = {
    pathHash: book.pathHash,
    chapterIndex: 0,
    chapterId: 'chapter',
    title: 'Chapter',
    html: '<p data-block="0">Retained text</p>',
    charCount: 100,
    cumulativeCharOffset: 0,
    blockCount: 1,
  };
  const state = { pathHash: book.pathHash, updatedAt: 1, percent: 20 };
  await putBookMetadata(book);
  await putChaptersBatch([chapter]);
  await putBookState(state);

  let finishTranslation!: () => void;
  const pendingTranslation = new Promise<void>((resolve) => {
    finishTranslation = resolve;
  });
  const translate = vi
    .spyOn(parserClient, 'translateTextState')
    .mockImplementationOnce(async () => {
      await pendingTranslation;
      return state;
    });
  const engine = configureCloudSyncEngine({ getSyncProvider: () => null });
  let finishUpdate!: () => void;
  const pendingUpdate = new Promise<void>((resolve) => {
    finishUpdate = resolve;
  });
  const winner = { ...book, parserVersion: parserVersion('txt'), cacheGeneration: 'winner' };
  vi.spyOn(engine, 'checkRemoteBookUpdate').mockImplementation(async () => {
    await pendingUpdate;
    return { status: 'updated', metadata: winner };
  });
  const originalTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, timeout, ...args) =>
    originalTimeout(callback, timeout === 2500 ? 0 : timeout, ...args)
  );
  const load = vi.spyOn(chapterLoader, 'loadBookChapter');
  const host = document.body.appendChild(document.createElement('div'));
  try {
    mountReader(book, host);
    await vi.waitFor(() => expect(translate).toHaveBeenCalledWith(book, state));
    const tx = (await getFolioDB()).transaction(['books', 'chapters', 'states'], 'readwrite');
    await tx.objectStore('books').put(winner);
    await tx
      .objectStore('chapters')
      .put({ ...chapter, html: '<p data-block="0">Winning text</p>' });
    await tx.objectStore('states').put({ ...state, updatedAt: 2, percent: 60 });
    await tx.done;
    finishUpdate();
    finishTranslation();
    await vi.waitFor(() =>
      expect(host.querySelector('.reader-prose')?.textContent).toContain('Winning text')
    );
    expect(translate).toHaveBeenLastCalledWith(winner, { ...state, updatedAt: 2, percent: 60 });
    expect(load.mock.calls.map(([edition]) => edition.cacheGeneration)).toEqual(['winner']);
  } finally {
    finishUpdate();
    finishTranslation();
    await act(() => render(null, host));
    host.remove();
    resetCloudSyncEngineForTests();
    vi.restoreAllMocks();
  }
});

it.each(['paginated', 'chapter-scroll', 'continuous-scroll'] as const)(
  'keeps a pending chapter turn during sync and flushes the settled destination (%s)',
  async (readingMode) => {
    const book: BookMetadata = {
      pathHash: `chapter-sync-${readingMode}`,
      relativePath: 'book.fb2',
      fileName: 'book.fb2',
      format: 'fb2',
      parserVersion: parserVersion('fb2'),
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
    await putChaptersBatch(chapters);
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
    const subscription = vi.spyOn(engine, 'subscribeEvents');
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
      mountReader(book, host);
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
      const previous = (await getBookState(book.pathHash))!;
      expect(previous.anchor?.chapterIndex).toBe(0);

      const remote = {
        ...previous,
        updatedAt: 2,
        percent: 5,
        anchor: { ...previous.anchor!, charOffset: 4, globalPercent: 5, updatedAt: 2 },
      };
      await act(() => subscription.mock.lastCall![0].onRemoteStateAdopted!(remote, previous));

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

      await act(() => render(null, host));
      expect((await getBookState(book.pathHash))?.anchor?.chapterIndex).toBe(0);
      expect(closeFlush).not.toHaveBeenCalled();
      releaseQueue();
      await vi.waitFor(() => expect(closeFlush).toHaveBeenCalledTimes(1));
      expect(chapterFlush).toHaveBeenCalledTimes(1);
    } finally {
      releaseQueue();
      await act(() => render(null, host));
      host.remove();
      resetCloudSyncEngineForTests();
      vi.restoreAllMocks();
      saveReaderSettings(settings);
    }
  }
);
