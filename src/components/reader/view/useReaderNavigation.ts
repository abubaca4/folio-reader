import { useCallback } from 'preact/hooks';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import {
  type BookChapterMetrics,
  computeGlobalPercent,
  globalPercentToLocation,
} from '@/reader/chapterMetrics';
import { type PaginatedTarget } from '../PaginatedView';
import type { ReaderBookState, ReaderModeState, ReaderProgressState } from './readerViewState';

export function useReaderNavigation(
  {
    book,
    setChapterIndex,
    setNavTarget,
    targetRevisionRef,
    setContinuousBaseChapter,
    navHistory,
    setNavHistory,
  }: ReaderBookState,
  { locationRef, pendingJumpChapter }: ReaderProgressState,
  { isPlainText }: ReaderModeState,
  metrics: BookChapterMetrics
) {
  const navigateToTarget = useCallback(
    (
      targetIdx: number,
      target: Omit<PaginatedTarget, 'revision' | 'chapterIndex'>,
      pushHistory = true,
      targetBook = book
    ) => {
      if (!targetBook) return;
      if (pushHistory && locationRef.current?.anchor) {
        const prevAnchor = locationRef.current.anchor;
        setNavHistory((prev) => [...prev.slice(-24), prevAnchor]);
      }
      const clamped = Math.max(0, Math.min(targetBook.chapterCount - 1, targetIdx));
      const nextTarget: PaginatedTarget = {
        ...target,
        chapterIndex: clamped,
        revision: ++targetRevisionRef.current,
      };
      setChapterIndex(clamped);
      setContinuousBaseChapter(clamped);
      setNavTarget(nextTarget);
    },
    [
      book,
      setContinuousBaseChapter,
      setNavHistory,
      setNavTarget,
      locationRef,
      targetRevisionRef,
      setChapterIndex,
    ]
  );

  const handleRequestChapter = useCallback(
    (targetIdx: number, targetEnd: boolean) => {
      navigateToTarget(targetIdx, { kind: targetEnd ? 'end' : 'start' }, false);
    },
    [navigateToTarget]
  );

  const handleNavBack = useCallback(() => {
    if (!book || navHistory.length === 0) return;
    const prevAnchor = navHistory[navHistory.length - 1]!;
    setNavHistory((prev) => prev.slice(0, -1));
    const idx = resolveChapterIndexForAnchor(book, prevAnchor);
    navigateToTarget(idx, { kind: 'anchor', anchor: prevAnchor }, false);
  }, [book, navHistory, navigateToTarget, setNavHistory]);

  const jumpToLocation = ({
    chapterIndex: idx,
    chapterFraction: fraction,
  }: ReturnType<typeof globalPercentToLocation>) => {
    pendingJumpChapter.current = idx;
    if (!book || !isPlainText) {
      navigateToTarget(idx, { kind: 'fraction', fraction });
      return;
    }
    const charCount = metrics.weights[idx] ?? 1;
    const charOffset = Math.round(charCount * fraction);
    if (charOffset <= 0 || charOffset >= charCount) {
      if (charOffset <= 0) navigateToTarget(idx, { kind: 'start' });
      else if (idx + 1 < metrics.chapterCount) {
        pendingJumpChapter.current = idx + 1;
        navigateToTarget(idx + 1, { kind: 'start' });
      } else navigateToTarget(idx, { kind: 'end' });
      return;
    }
    navigateToTarget(idx, {
      kind: 'anchor',
      anchor: {
        chapterId: book.chapterIds?.[idx] ?? '',
        chapterIndex: idx,
        blockIndex: 0,
        charOffset,
        contextBefore: '',
        contextAfter: '',
        globalPercent: computeGlobalPercent(metrics, idx, charOffset / charCount),
        updatedAt: Date.now(),
      },
    });
  };
  return { navigateToTarget, handleRequestChapter, handleNavBack, jumpToLocation };
}

export type ReaderNavigation = ReturnType<typeof useReaderNavigation>;
