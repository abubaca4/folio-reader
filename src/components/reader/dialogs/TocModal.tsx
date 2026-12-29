import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { type BookChapterMetrics, getChapterTocStats } from '@/reader/chapterMetrics';
import type { BookmarkItem, BookMetadata, TocItem } from '@/types/book';

export interface TocModalProps {
  book: BookMetadata;
  metrics: BookChapterMetrics;
  currentChapterIndex: number;
  bookmarks: BookmarkItem[];
  bookmarksOnly?: boolean;
  hasConfirmation?: boolean;
  onSelectChapter: (chapterIndex: number, anchorId?: string) => void;
  onSelectBookmark: (bookmark: BookmarkItem) => void;
  onDeleteBookmark: (bookmarkId: string) => void;
  onClose: () => void;
}

function collectExpandableIds(items: TocItem[], out: Set<string>): void {
  for (const item of items) {
    if (item.children.length > 0) {
      out.add(item.id);
      collectExpandableIds(item.children, out);
    }
  }
}

function collectAncestorIdsForChapter(
  items: TocItem[],
  targetIdx: number,
  path: string[]
): string[] | null {
  for (const item of items) {
    if (item.children.length > 0) {
      const found = collectAncestorIdsForChapter(item.children, targetIdx, [...path, item.id]);
      if (found) return found;
    }
    if (item.chapterIndex === targetIdx) {
      return path;
    }
  }
  return null;
}

function hasChapterInSubtree(items: TocItem[], targetIdx: number): boolean {
  for (const item of items) {
    if (item.chapterIndex === targetIdx || hasChapterInSubtree(item.children, targetIdx)) {
      return true;
    }
  }
  return false;
}

function collectMatchingTocIds(items: TocItem[], query: string, ids: Set<string>): boolean {
  let hasMatch = false;
  for (const item of items) {
    const hasMatchingChild = collectMatchingTocIds(item.children, query, ids);
    if (hasMatchingChild || item.title.toLowerCase().includes(query)) {
      ids.add(item.id);
      hasMatch = true;
    }
  }
  return hasMatch;
}

function TocBranch({
  items,
  metrics,
  currentChapterIndex,
  expandedIds,
  matchingIds,
  depth = 0,
  onToggleExpand,
  onSelect,
}: {
  items: TocItem[];
  metrics: BookChapterMetrics;
  currentChapterIndex: number;
  expandedIds: Set<string>;
  matchingIds: Set<string> | null;
  depth?: number;
  onToggleExpand: (id: string) => void;
  onSelect: TocModalProps['onSelectChapter'];
}) {
  const { t } = useI18n();
  const visibleItems = matchingIds ? items.filter((item) => matchingIds.has(item.id)) : items;
  if (visibleItems.length === 0) return null;

  const hasLevelParents = !matchingIds && visibleItems.some((item) => item.children.length > 0);

  return (
    <ul class={`toc-list ${depth > 0 ? 'toc-list-nested' : ''}`}>
      {visibleItems.map((item) => {
        const hasChildren = item.children.length > 0;
        const isExpanded = expandedIds.has(item.id);
        const isActive =
          item.chapterIndex === currentChapterIndex &&
          !hasChapterInSubtree(item.children, currentChapterIndex);
        const stats = getChapterTocStats(metrics, item.chapterIndex);

        return (
          <li key={item.id} class="toc-node">
            <div class="toc-row">
              {hasChildren && !matchingIds ? (
                <button
                  type="button"
                  class="toc-toggle-btn"
                  aria-expanded={isExpanded}
                  aria-label={isExpanded ? t('reader.collapseAll') : t('reader.expandAll')}
                  onClick={() => onToggleExpand(item.id)}
                >
                  {isExpanded ? '▾' : '▸'}
                </button>
              ) : depth > 0 ? (
                <span class="toc-leaf-dot" aria-hidden="true">
                  •
                </span>
              ) : hasLevelParents ? (
                <span class="toc-toggle-spacer" aria-hidden="true" />
              ) : null}

              <button
                type="button"
                class={`toc-item-btn ${isActive ? 'toc-item-active' : ''}`}
                onClick={() => onSelect(item.chapterIndex, item.anchorId)}
              >
                <span class="toc-item-title">{item.title}</span>
                <span class="toc-item-meta-row">
                  {!metrics.fixedPages && (
                    <span class="toc-item-meta">
                      {t('reader.tocEntryLength', { length: stats.pageLength })}
                    </span>
                  )}
                  <span class="toc-item-meta">
                    {t('reader.tocEntryPosition', {
                      percent: stats.startPercent.toFixed(1),
                      page: stats.startPage,
                    })}
                  </span>
                </span>
              </button>
            </div>

            {hasChildren && (matchingIds || isExpanded) && (
              <TocBranch
                items={item.children}
                metrics={metrics}
                currentChapterIndex={currentChapterIndex}
                expandedIds={expandedIds}
                matchingIds={matchingIds}
                depth={depth + 1}
                onToggleExpand={onToggleExpand}
                onSelect={onSelect}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function TocModal({
  book,
  metrics,
  currentChapterIndex,
  bookmarks,
  bookmarksOnly = false,
  onSelectChapter,
  onSelectBookmark,
  onDeleteBookmark,
  hasConfirmation = false,
  onClose,
}: TocModalProps) {
  const { t } = useI18n();
  const [selectedTab, setTab] = useState<'toc' | 'bookmarks'>('toc');
  const tab = bookmarksOnly ? 'bookmarks' : selectedTab;
  const toc = useTocNavigation(book.toc, currentChapterIndex, tab);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !hasConfirmation) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose, hasConfirmation]);

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t(bookmarksOnly ? 'reader.bookmarks' : 'reader.toc')}
      data-testid={bookmarksOnly ? 'bookmarks-panel' : 'toc-panel'}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="modal-dialog card toc-modal-dialog">
        <div class="modal-header-row">
          <TocTabs
            bookmarksOnly={bookmarksOnly}
            count={bookmarks.length}
            tab={tab}
            onSelect={setTab}
          />
          <button type="button" class="nav-btn" aria-label={t('common.close')} onClick={onClose}>
            ×
          </button>
        </div>

        {tab === 'toc' ? (
          <>
            {book.toc.length > 0 && <TocSearch navigation={toc} />}
            <TocExpansionControls navigation={toc} />
            <div class="modal-scroll-body" ref={toc.tocScrollRef}>
              {book.toc.length === 0 ? (
                <p class="muted">{t('reader.tocEmpty')}</p>
              ) : toc.matchingIds?.size === 0 ? (
                <p class="muted" role="status">
                  {t('reader.tocSearchEmpty')}
                </p>
              ) : (
                <div class="toc-root">
                  <TocBranch
                    items={book.toc}
                    metrics={metrics}
                    currentChapterIndex={currentChapterIndex}
                    expandedIds={toc.expandedIds}
                    matchingIds={toc.matchingIds}
                    onToggleExpand={toc.toggleExpand}
                    onSelect={(idx, anchorId) => {
                      onSelectChapter(idx, anchorId);
                      onClose();
                    }}
                  />
                </div>
              )}
            </div>
          </>
        ) : (
          <BookmarkList
            bookmarks={bookmarks}
            onSelect={(bookmark) => {
              onSelectBookmark(bookmark);
              onClose();
            }}
            onDelete={onDeleteBookmark}
          />
        )}
      </div>
    </div>
  );
}

type TocTab = 'toc' | 'bookmarks';

function useTocNavigation(items: TocItem[], currentChapterIndex: number, tab: TocTab) {
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLowerCase();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const tocScrollRef = useRef<HTMLDivElement>(null);

  const matchingIds = useMemo(() => {
    if (!normalizedQuery) return null;
    const ids = new Set<string>();
    collectMatchingTocIds(items, normalizedQuery, ids);
    return ids;
  }, [items, normalizedQuery]);

  useEffect(() => {
    if (tab !== 'toc') return;
    const raf = requestAnimationFrame(() => {
      const list = tocScrollRef.current;
      if (!list) return;
      list.scrollTop = 0;
      if (!normalizedQuery) {
        list.querySelector('.toc-item-active')?.scrollIntoView({ block: 'center' });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [tab, normalizedQuery]);

  const allExpandableIds = useMemo(() => {
    const s = new Set<string>();
    collectExpandableIds(items, s);
    return s;
  }, [items]);

  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    const path = collectAncestorIdsForChapter(items, currentChapterIndex, []);
    if (path) {
      for (const id of path) initial.add(id);
    } else {
      for (const item of items) {
        if (item.children.length > 0) initial.add(item.id);
      }
    }
    return initial;
  });

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  return {
    query,
    setQuery,
    searchInputRef,
    tocScrollRef,
    matchingIds,
    allExpandableIds,
    expandedIds,
    setExpandedIds,
    toggleExpand,
  };
}

function TocSearch({ navigation }: { navigation: ReturnType<typeof useTocNavigation> }) {
  const { t } = useI18n();
  const { searchInputRef, query, setQuery } = navigation;
  return (
    <div class="search-input-row">
      <input
        ref={searchInputRef}
        type="search"
        class="text-input toc-search-input"
        aria-label={t('reader.tocSearchLabel')}
        placeholder={t('reader.tocSearchPlaceholder')}
        value={query}
        onInput={(e) => setQuery(e.currentTarget.value)}
      />
      {query && (
        <button
          type="button"
          class="nav-btn"
          aria-label={t('reader.tocSearchClear')}
          title={t('reader.tocSearchClear')}
          onClick={() => {
            setQuery('');
            searchInputRef.current?.focus();
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

function TocExpansionControls({ navigation }: { navigation: ReturnType<typeof useTocNavigation> }) {
  const { t } = useI18n();
  const { allExpandableIds, matchingIds, setExpandedIds } = navigation;
  if (allExpandableIds.size === 0 || matchingIds) return null;
  return (
    <div class="toc-controls-row">
      <button
        type="button"
        class="nav-btn"
        data-testid="toc-expand-all-btn"
        onClick={() => setExpandedIds(new Set(allExpandableIds))}
      >
        {t('reader.expandAll')}
      </button>
      <button
        type="button"
        class="nav-btn"
        data-testid="toc-collapse-all-btn"
        onClick={() => setExpandedIds(new Set())}
      >
        {t('reader.collapseAll')}
      </button>
    </div>
  );
}

function TocTabs({
  bookmarksOnly,
  count,
  tab,
  onSelect,
}: {
  bookmarksOnly: boolean;
  count: number;
  tab: TocTab;
  onSelect: (tab: TocTab) => void;
}) {
  const { t } = useI18n();
  return bookmarksOnly ? (
    <strong>
      {t('reader.bookmarks')} ({count})
    </strong>
  ) : (
    <div class="modal-tabs" role="tablist">
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'toc'}
        class={`nav-btn ${tab === 'toc' ? 'nav-btn-active' : ''}`}
        onClick={() => onSelect('toc')}
      >
        {t('reader.toc')}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'bookmarks'}
        class={`nav-btn ${tab === 'bookmarks' ? 'nav-btn-active' : ''}`}
        data-testid="toc-bookmarks-tab"
        onClick={() => onSelect('bookmarks')}
      >
        {t('reader.bookmarks')} ({count})
      </button>
    </div>
  );
}

function BookmarkList({
  bookmarks,
  onSelect,
  onDelete,
}: {
  bookmarks: BookmarkItem[];
  onSelect: TocModalProps['onSelectBookmark'];
  onDelete: TocModalProps['onDeleteBookmark'];
}) {
  const { t } = useI18n();
  return (
    <div class="modal-scroll-body">
      {bookmarks.length === 0 ? (
        <p class="muted">{t('reader.bookmarksEmpty')}</p>
      ) : (
        <ul class="bookmark-list">
          {bookmarks.map((bm) => (
            <li key={bm.id} class="bookmark-row">
              <button type="button" class="toc-item-btn" onClick={() => onSelect(bm)}>
                <span class="toc-item-title">{bm.label}</span>
                <span class="toc-item-meta-row">
                  <span class="toc-item-meta">{bm.anchor.globalPercent.toFixed(2)}%</span>
                </span>
              </button>
              <button
                type="button"
                class="nav-btn"
                aria-label={t('common.delete')}
                onClick={() => onDelete(bm.id)}
              >
                {t('common.delete')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
