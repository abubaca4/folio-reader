import { h, render } from 'preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ReaderView } from '@/components/reader/ReaderView';
import {
  getBookState,
  loadReaderSettings,
  putBookMetadata,
  putBookState,
  putChaptersBatch,
  saveReaderSettings,
} from '@/storage';
import { resolveStateConflict } from '@/sync';
import type { BookStateRecord } from '@/types/book';
import { makeMeta, waitForReaderLoaded, resetReaderTestState } from './readerFixtures';

async function seedSyncReader() {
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
  return meta;
}

describe('reader state adoption', () => {
  beforeEach(resetReaderTestState);

  it('adopts the furthest concurrent position silently but honors one-sided rewinds', () => {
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
  });

  it('adopts remote positions silently and preserves deleted bookmarks', async () => {
    const meta = await seedSyncReader();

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
});
