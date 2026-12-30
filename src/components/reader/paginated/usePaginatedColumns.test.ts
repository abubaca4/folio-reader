// @vitest-environment happy-dom
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, it, vi } from 'vitest';
import { createExternalImageLoader } from '@/reader/externalImages/chapterImages';
import type { ReadingAnchor } from '@/types/book';
import type { PaginatedTarget } from './readerTarget';
import { usePaginatedImages } from './usePaginatedColumns';

vi.mock('@/reader/chapterLoader', () => ({ hydrateChapterImages: () => () => {} }));
vi.mock('@/reader/externalImages/chapterImages', () => ({ createExternalImageLoader: vi.fn() }));

it('retains the first anchor when several images reflow a panned sheet in one frame', async () => {
  const stage = document.createElement('div');
  stage.scrollTop = 100;
  const layoutTarget: { current: PaginatedTarget | null } = {
    current: { kind: 'start', chapterIndex: 0, revision: 1 },
  };
  const setGeometryRevision = vi.fn();
  const state = {
    proseRef: { current: document.createElement('div') },
    stageRef: { current: stage },
    alignedSheet: { current: { top: 0, left: 0 } },
    appliedRevisionRef: { current: 1 },
    layoutTarget,
    setGeometryRevision,
  };
  const anchor: ReadingAnchor = {
    chapterId: 'chapter',
    chapterIndex: 0,
    blockIndex: 4,
    charOffset: 12,
    contextBefore: '',
    contextAfter: '',
    globalPercent: 0,
    updatedAt: 0,
  };
  const shifted = { ...anchor, blockIndex: 2, charOffset: 6 };
  const captureAnchor = vi.fn().mockReturnValueOnce(anchor).mockReturnValue(shifted);
  const present = vi.fn<NonNullable<ReturnType<typeof createExternalImageLoader>>>();
  vi.mocked(createExternalImageLoader).mockReturnValue(present);
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback));
  const host = document.createElement('div');
  function Harness() {
    usePaginatedImages(
      {
        book: { pathHash: 'book' },
        chapter: {
          pathHash: 'book',
          chapterIndex: 0,
          chapterId: 'chapter',
          title: '',
          html: '',
          charCount: 0,
          cumulativeCharOffset: 0,
          blockCount: 0,
        },
      },
      state,
      captureAnchor
    );
    return null;
  }
  try {
    await act(() => render(h(Harness, {}), host));
    const revealImage = present.mock.calls[0]![1];
    const marker = document.createElement('span');
    const reveal = vi.fn();

    revealImage(marker, reveal);
    revealImage(marker, reveal);
    expect(reveal).toHaveBeenCalledTimes(2);
    expect(captureAnchor).toHaveBeenCalledOnce();
    expect(layoutTarget.current?.anchor).toBe(anchor);
    expect(frames).toHaveLength(1);
    frames.shift()!(0);
    expect(setGeometryRevision).toHaveBeenCalledOnce();

    revealImage(marker, reveal);
    expect(captureAnchor).toHaveBeenCalledTimes(2);
    expect(layoutTarget.current?.anchor).toBe(shifted);
  } finally {
    await act(() => render(null, host));
    vi.restoreAllMocks();
  }
});
