import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { type BookChapterMetrics, getChapterTocStats } from '@/reader/chapterMetrics';
import type { BookmarkItem, BookMetadata, TocItem } from '@/types/book';

export interface TocModalProps {
  book: BookMetadata;
  metrics: BookChapterMetrics;
  currentChapterIndex: number;
  bookmarks: BookmarkItem[];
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

function collectAncestorIdsForChapter(items: TocItem[], targetIdx: number, path: string[]): string[] | null {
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

function filterTocItems(items: TocItem[], query: string): TocItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  const out: TocItem[] = [];
  for (const item of items) {
    if (item.title.toLowerCase().includes(q)) {
      out.push(item);
      continue;
    }
    const filteredChildren = filterTocItems(item.children, q);
    if (filteredChildren.length > 0) {
      out.push({ ...item, children: filteredChildren });
    }
  }
  return out;
}

function hasChapterInSubtree(items: TocItem[], targetIdx: number): boolean {
  for (const item of items) {
    if (item.chapterIndex === targetIdx || hasChapterInSubtree(item.children, targetIdx)) {
      return true;
    }
  }
  return false;
}

function TocBranch({
  items,
  metrics,
  currentChapterIndex,
  expandedIds,
  depth = 0,
  onToggleExpand,
  onSelect,
}: {
  items: TocItem[];
  metrics: BookChapterMetrics;
  currentChapterIndex: number;
  expandedIds: Set<string>;
  depth?: number;
  onToggleExpand: (id: string) => void;
  onSelect: TocModalProps['onSelectChapter'];
}) {
  const { t } = useI18n();
  if (items.length === 0) return null;

  const hasLevelParents = items.some((it) => it.children.length > 0);

  return (
    <ul class={`toc-list ${depth > 0 ? 'toc-list-nested' : ''}`}>
      {items.map((item) => {
        const hasChildren = item.children.length > 0;
        const isExpanded = expandedIds.has(item.id);
        const isActive =
          item.chapterIndex === currentChapterIndex &&
          !hasChapterInSubtree(item.children, currentChapterIndex);
        const stats = getChapterTocStats(metrics, item.chapterIndex);

        return (
          <li key={item.id} class="toc-node">
            <div class="toc-row">
              {hasChildren ? (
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
                <span class="toc-leaf-dot" aria-hidden="true">•</span>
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
                  <span class="toc-item-meta">
                    {t('reader.tocEntryLength', { length: stats.pageLength })}
                  </span>
                  <span class="toc-item-meta">
                    {t('reader.tocEntryPosition', {
                      percent: stats.startPercent.toFixed(1),
                      page: stats.startPage,
                    })}
                  </span>
                </span>
              </button>
            </div>

            {hasChildren && isExpanded && (
              <TocBranch
                items={item.children}
                metrics={metrics}
                currentChapterIndex={currentChapterIndex}
                expandedIds={expandedIds}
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
  onSelectChapter,
  onSelectBookmark,
  onDeleteBookmark,
  onClose,
}: TocModalProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<'toc' | 'bookmarks'>('toc');
  const [tocQuery, setTocQuery] = useState('');
  const filteredToc = useMemo(() => filterTocItems(book.toc, tocQuery), [book.toc, tocQuery]);

  const allExpandableIds = useMemo(() => {
    const s = new Set<string>();
    collectExpandableIds(book.toc, s);
    return s;
  }, [book.toc]);

  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    const path = collectAncestorIdsForChapter(book.toc, currentChapterIndex, []);
    if (path) {
      for (const id of path) initial.add(id);
    } else {
      for (const item of book.toc) {
        if (item.children.length > 0) initial.add(item.id);
      }
    }
    return initial;
  });

  // While searching, every ancestor of a match is expanded so results show.
  const renderExpandedIds = useMemo(() => {
    if (!tocQuery.trim()) return expandedIds;
    const s = new Set<string>();
    collectExpandableIds(filteredToc, s);
    return s;
  }, [tocQuery, filteredToc, expandedIds]);

  const tocScrollRef = useRef<HTMLDivElement>(null);

  // On open (and when returning to the TOC tab), scroll the list so the
  // current chapter is visible instead of always starting at the top.
  useEffect(() => {
    if (tab !== 'toc') return;
    const raf = requestAnimationFrame(() => {
      const active = tocScrollRef.current?.querySelector<HTMLElement>('.toc-item-active');
      active?.scrollIntoView({ block: 'center' });
    });
    return () => cancelAnimationFrame(raf);
  }, [tab]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('reader.toc')}
      data-testid="toc-panel"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="modal-dialog card toc-modal-dialog">
        <div class="modal-header-row">
          <div class="modal-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'toc'}
              class={`nav-btn ${tab === 'toc' ? 'nav-btn-active' : ''}`}
              onClick={() => setTab('toc')}
            >
              {t('reader.toc')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'bookmarks'}
              class={`nav-btn ${tab === 'bookmarks' ? 'nav-btn-active' : ''}`}
              data-testid="toc-bookmarks-tab"
              onClick={() => setTab('bookmarks')}
            >
              {t('reader.bookmarks')} ({bookmarks.length})
            </button>
          </div>
          <button type="button" class="nav-btn" aria-label={t('common.close')} onClick={onClose}>
            ×
          </button>
        </div>

        {tab === 'toc' ? (
          <>
            {book.toc.length > 0 && (
              <div class="toc-search-row">
                <input
                  type="search"
                  class="toc-search-input"
                  data-testid="toc-search-input"
                  placeholder={t('reader.tocSearchPlaceholder')}
                  value={tocQuery}
                  onInput={(e) => setTocQuery((e.currentTarget as HTMLInputElement).value)}
                />
              </div>
            )}
            {allExpandableIds.size > 0 && (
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
            )}

            <div class="modal-scroll-body" ref={tocScrollRef}>
              {book.toc.length === 0 ? (
                <p class="muted">{t('reader.tocEmpty')}</p>
              ) : filteredToc.length === 0 ? (
                <p class="muted">{t('reader.tocSearchEmpty')}</p>
              ) : (
                <div class="toc-root">
                  <TocBranch
                    items={filteredToc}
                    metrics={metrics}
                    currentChapterIndex={currentChapterIndex}
                    expandedIds={renderExpandedIds}
                    onToggleExpand={toggleExpand}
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
          <div class="modal-scroll-body">
            {bookmarks.length === 0 ? (
              <p class="muted">{t('reader.bookmarksEmpty')}</p>
            ) : (
              <ul class="bookmark-list">
                {bookmarks.map((bm) => (
                  <li key={bm.id} class="bookmark-row">
                    <button
                      type="button"
                      class="toc-item-btn"
                      onClick={() => {
                        onSelectBookmark(bm);
                        onClose();
                      }}
                    >
                      <span class="toc-item-title">{bm.label}</span>
                      <span class="toc-item-meta-row">
                        <span class="toc-item-meta">{bm.anchor.globalPercent.toFixed(2)}%</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      class="nav-btn"
                      aria-label={t('common.delete')}
                      onClick={() => onDeleteBookmark(bm.id)}
                    >
                      {t('common.delete')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
