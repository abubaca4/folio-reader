import { useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { searchBook } from '@/reader/bookSearch';
import type { BookChapterMetrics } from '@/reader/chapterMetrics';
import type { BookMetadata } from '@/types/book';
import type { SearchMatch } from '@/types/reader';

export interface SearchModalProps {
  book: BookMetadata;
  metrics: BookChapterMetrics;
  currentChapterIndex: number;
  matches: SearchMatch[];
  activeMatchIndex: number;
  query: string;
  onResultsChange: (query: string, matches: SearchMatch[], activeIndex: number) => void;
  onSelectMatch: (match: SearchMatch, index: number) => void;
  onClose: () => void;
}

export function SearchModal({
  book,
  metrics,
  currentChapterIndex,
  matches,
  activeMatchIndex,
  query: initialQuery,
  onResultsChange,
  onSelectMatch,
  onClose,
}: SearchModalProps) {
  const { t } = useI18n();
  const search = useBookSearchDialog({
    book,
    metrics,
    currentChapterIndex,
    initialQuery,
    onResultsChange,
    onClose,
  });
  const { searching, progress } = search;

  const stepMatch = (delta: number) => {
    if (matches.length === 0) return;
    const nextIdx = (activeMatchIndex + delta + matches.length) % matches.length;
    const target = matches[nextIdx];
    if (target) {
      onSelectMatch(target, nextIdx);
    }
  };

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('reader.searchTitle')}
      data-testid="search-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="modal-dialog card search-modal-dialog">
        <div class="modal-header-row">
          <strong>{t('reader.searchTitle')}</strong>
          <button type="button" class="nav-btn" aria-label={t('common.close')} onClick={onClose}>
            ×
          </button>
        </div>

        <SearchForm search={search} />

        <SearchResultsToolbar
          format={book.format}
          searching={searching}
          progress={progress}
          count={matches.length}
          stepMatch={stepMatch}
        />

        <SearchResults
          matches={matches}
          activeMatchIndex={activeMatchIndex}
          initialQuery={initialQuery}
          searching={searching}
          onSelectMatch={onSelectMatch}
        />
      </div>
    </div>
  );
}

function useBookSearchDialog({
  book,
  metrics,
  currentChapterIndex,
  initialQuery,
  onResultsChange,
  onClose,
}: Pick<
  SearchModalProps,
  'book' | 'metrics' | 'currentChapterIndex' | 'onResultsChange' | 'onClose'
> & {
  initialQuery: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [query, setQuery] = useState(initialQuery);
  const [fromBeginning, setFromBeginning] = useState(true);
  const [searching, setSearching] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      abortRef.current?.abort();
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [onClose]);

  const handleSearchSubmit = async (e: Event) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setSearching(true);
    setProgress({ done: 0, total: book.chapterCount });

    try {
      const found = await searchBook({
        book,
        metrics,
        query: trimmed,
        fromBeginning,
        currentChapterIndex,
        signal: controller.signal,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      if (!controller.signal.aborted) {
        onResultsChange(trimmed, found, found.length > 0 ? 0 : -1);
      }
    } finally {
      if (!controller.signal.aborted) {
        setSearching(false);
      }
    }
  };
  return {
    inputRef,
    query,
    setQuery,
    fromBeginning,
    setFromBeginning,
    searching,
    progress,
    handleSearchSubmit,
  };
}

function SearchResults({
  matches,
  activeMatchIndex,
  initialQuery,
  searching,
  onSelectMatch,
}: Pick<SearchModalProps, 'matches' | 'activeMatchIndex' | 'onSelectMatch'> & {
  initialQuery: string;
  searching: boolean;
}) {
  const { t } = useI18n();
  return (
    <div class="modal-scroll-body">
      {matches.length === 0 && !searching ? (
        <p class="muted">{initialQuery ? t('reader.searchNoMatches') : ''}</p>
      ) : (
        <ul class="search-results-list">
          {matches.map((m, idx) => (
            <li key={m.id}>
              <button
                type="button"
                class={`search-match-btn ${idx === activeMatchIndex ? 'search-match-active' : ''}`}
                data-testid={`search-match-${idx}`}
                onClick={() => onSelectMatch(m, idx)}
              >
                <div class="search-match-header">
                  {m.chapterTitle && <span>{m.chapterTitle}</span>}
                  <span class="muted">{m.globalPercent.toFixed(1)}%</span>
                </div>
                <div class="search-match-snippet">{m.snippet}</div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SearchResultsToolbar({
  format,
  searching,
  progress,
  count,
  stepMatch,
}: {
  format: BookMetadata['format'];
  searching: boolean;
  progress: { done: number; total: number } | null;
  count: number;
  stepMatch: (delta: number) => void;
}) {
  const { t } = useI18n();
  return (
    <div class="search-results-toolbar">
      <span class="muted" data-testid="search-count">
        {searching && progress
          ? format === 'txt'
            ? t('reader.searchingTextProgress', {
                percent: Math.round((100 * progress.done) / progress.total),
              })
            : t('reader.searchingProgress', { done: progress.done, total: progress.total })
          : t('reader.searchResultsCount', { count: count })}
      </span>
      {count > 0 && (
        <div class="search-nav-btns">
          <button
            type="button"
            class="nav-btn"
            data-testid="search-prev-match"
            onClick={() => stepMatch(-1)}
          >
            ↑ {t('reader.searchPrev')}
          </button>
          <button
            type="button"
            class="nav-btn"
            data-testid="search-next-match"
            onClick={() => stepMatch(1)}
          >
            {t('reader.searchNext')} ↓
          </button>
        </div>
      )}
    </div>
  );
}

function SearchForm({ search }: { search: ReturnType<typeof useBookSearchDialog> }) {
  const { t } = useI18n();
  const {
    inputRef,
    query,
    setQuery,
    fromBeginning,
    setFromBeginning,
    searching,
    handleSearchSubmit,
  } = search;
  return (
    <form class="search-form" onSubmit={(e) => void handleSearchSubmit(e)}>
      <div class="search-input-row">
        <input
          ref={inputRef}
          type="search"
          class="text-input"
          data-testid="search-input"
          value={query}
          placeholder={t('reader.searchPlaceholder')}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
        />
        <button
          type="submit"
          class="primary-btn"
          data-testid="search-submit-btn"
          disabled={searching || !query.trim()}
        >
          {t('reader.searchButton')}
        </button>
      </div>

      <label class="checkbox-row">
        <input
          type="checkbox"
          checked={fromBeginning}
          onChange={(e) => setFromBeginning((e.target as HTMLInputElement).checked)}
        />
        <span>{t('reader.searchFromBeginning')}</span>
      </label>
    </form>
  );
}
