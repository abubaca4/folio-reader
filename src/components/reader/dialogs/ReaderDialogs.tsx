import { ConfirmDialog } from '@/components/ConfirmDialog';
import { lazyView } from '@/components/lazyView';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import { globalPercentToLocation, virtualPageToLocation } from '@/reader/chapterMetrics';
import type { ReadingAnchor } from '@/types/book';
import { BookPropertiesModal } from './BookPropertiesModal';
import { JumpToModal } from './JumpToModal';
import { SearchModal } from './SearchModal';
import { TocModal } from './TocModal';
import type { ReaderPresentationProps } from '../view/useReaderController';

const FootnoteOverlay = lazyView(() => import('./FootnoteOverlay').then((m) => m.FootnoteOverlay));

export function ReaderDialogs({ model }: Pick<ReaderPresentationProps, 'model'>) {
  return (
    <>
      <ReaderTocDialogs model={model} />
      <ReaderSearchDialog model={model} />
      <ReaderUtilityDialogs model={model} />
    </>
  );
}
function ReaderTocDialogs({ model }: Pick<ReaderPresentationProps, 'model'>) {
  const { t } = model.i18n;
  const { book, chapterIndex } = model.bookState;
  const { bookmarks } = model.progress;
  const { hasToc } = model.modes;
  const { showNavigation, setShowNavigation, bookmarkRemoval, setBookmarkRemoval } = model.overlays;
  const { showToast } = model.toast;
  const { navigateToTarget } = model.navigation;
  const { handleDeleteBookmark } = model.actions;
  const { metrics } = model;

  return (
    <>
      {book && showNavigation && (
        <TocModal
          book={book}
          metrics={metrics}
          bookmarksOnly={!hasToc}
          currentChapterIndex={chapterIndex}
          bookmarks={bookmarks}
          onSelectChapter={(idx, anchorId) =>
            navigateToTarget(
              idx,
              book.format !== 'fb2' && anchorId ? { kind: 'fragment', anchorId } : { kind: 'start' }
            )
          }
          onSelectBookmark={(bm) => {
            const idx = resolveChapterIndexForAnchor(book, bm.anchor);
            navigateToTarget(idx, { kind: 'anchor', anchor: bm.anchor });
          }}
          hasConfirmation={bookmarkRemoval !== null}
          onDeleteBookmark={(id) => {
            const bookmark = bookmarks.find((item) => item.id === id);
            if (bookmark)
              setBookmarkRemoval({ id, label: bookmark.label, pathHash: book.pathHash });
          }}
          onClose={() => setShowNavigation(false)}
        />
      )}

      {book && bookmarkRemoval?.pathHash === book.pathHash && (
        <ConfirmDialog
          title={t('reader.deleteBookmark')}
          message={t('reader.deleteBookmarkConfirm', { label: bookmarkRemoval.label })}
          confirmLabel={t('common.delete')}
          cancelLabel={t('common.cancel')}
          confirmDanger
          onCancel={() => setBookmarkRemoval(null)}
          onConfirm={() => {
            setBookmarkRemoval(null);
            handleDeleteBookmark(bookmarkRemoval.id);
            showToast(t('reader.bookmarkRemoved'));
          }}
        />
      )}
    </>
  );
}
function ReaderSearchDialog({ model }: Pick<ReaderPresentationProps, 'model'>) {
  const { book, chapterIndex } = model.bookState;
  const { showSearch, setShowSearch, searchState, setSearchState } = model.overlays;
  const { navigateToTarget } = model.navigation;
  const { metrics } = model;

  return (
    <>
      {book && showSearch && (
        <SearchModal
          book={book}
          metrics={metrics}
          currentChapterIndex={chapterIndex}
          matches={searchState.matches}
          activeMatchIndex={searchState.activeIndex}
          query={searchState.query}
          onResultsChange={(query, matches, activeIndex) =>
            setSearchState({ query, matches, activeIndex })
          }
          onSelectMatch={(match, idx) => {
            setSearchState((prev) => ({ ...prev, activeIndex: idx }));
            const chId =
              book.chapterIds?.[match.chapterIndex] ??
              book.spineHrefs?.[match.chapterIndex] ??
              `sec-${match.chapterIndex}`;
            const anchor: ReadingAnchor = {
              chapterId: chId,
              chapterIndex: match.chapterIndex,
              blockIndex: match.blockIndex,
              charOffset: match.charOffset,
              contextBefore: match.contextBefore,
              contextAfter: match.contextAfter,
              globalPercent: match.globalPercent,
              updatedAt: Date.now(),
            };
            navigateToTarget(match.chapterIndex, { kind: 'anchor', anchor });
            setShowSearch(false);
          }}
          onClose={() => setShowSearch(false)}
        />
      )}
    </>
  );
}
function ReaderUtilityDialogs({ model }: Pick<ReaderPresentationProps, 'model'>) {
  const { book } = model.bookState;
  const { showJump, setShowJump, showInfo, setShowInfo, activeFootnote, setActiveFootnote } =
    model.overlays;
  const { reloadBook } = model.chapterLifecycle;
  const { jumpToLocation } = model.navigation;
  const { persistBookStateNow, handleLayoutChange, handleTogglePin } = model.actions;
  const { metrics } = model;
  const { currentPercent } = model;

  return (
    <>
      {book && showJump && (
        <JumpToModal
          metrics={metrics}
          currentPercent={currentPercent}
          onJumpToPercent={(pct) => jumpToLocation(globalPercentToLocation(metrics, pct))}
          onJumpToPage={(pageOneBased) =>
            jumpToLocation(virtualPageToLocation(metrics, pageOneBased))
          }
          onClose={() => setShowJump(false)}
        />
      )}

      {book && showInfo && (
        <BookPropertiesModal
          book={book}
          onDocumentLayoutChange={handleLayoutChange}
          beforeEncodingChange={() => persistBookStateNow()}
          onEncodingChange={() => reloadBook((value) => value + 1)}
          onTogglePin={() => void handleTogglePin()}
          onClose={() => setShowInfo(false)}
        />
      )}

      {activeFootnote && (
        <FootnoteOverlay footnote={activeFootnote} onClose={() => setActiveFootnote(null)} />
      )}
    </>
  );
}
