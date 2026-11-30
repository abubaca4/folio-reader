import { useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { loadEpubChapter } from '@/parsers';
import { navigateTo } from '@/router/hashRouter';
import {
  CacheManager,
  getAsset,
  getBookMetadata,
  getChapter,
  getFootnote,
  listBooks,
} from '@/storage';
import type { BookMetadata, ChapterRecord, FootnoteRecord, TocItem } from '@/types/book';

function TocBranch({
  items,
  currentChapterIndex,
  onSelect,
}: {
  items: TocItem[];
  currentChapterIndex: number;
  onSelect: (chapterIndex: number) => void;
}) {
  if (items.length === 0) return null;
  return (
    <ul class="toc-list">
      {items.map((item) => (
        <li key={item.id}>
          <button
            type="button"
            class={`toc-item-btn ${item.chapterIndex === currentChapterIndex ? 'toc-item-active' : ''}`}
            onClick={() => onSelect(item.chapterIndex)}
          >
            {item.title}
          </button>
          {item.children.length > 0 && (
            <TocBranch
              items={item.children}
              currentChapterIndex={currentChapterIndex}
              onSelect={onSelect}
            />
          )}
        </li>
      ))}
    </ul>
  );
}

export function ReaderPreviewView({ pathHash }: { pathHash?: string }) {
  const { t } = useI18n();
  const contentRef = useRef<HTMLDivElement>(null);

  const [book, setBook] = useState<BookMetadata | null>(null);
  const [chapterIndex, setChapterIndex] = useState(0);
  const [chapter, setChapter] = useState<ChapterRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showToc, setShowToc] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [activeFootnote, setActiveFootnote] = useState<{
    id: string;
    record: FootnoteRecord | null;
  } | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrorMsg(null);
    setChapter(null);
    setShowToc(false);
    setShowInfo(false);
    setActiveFootnote(null);

    void (async () => {
      try {
        let meta: BookMetadata | undefined;
        if (pathHash) {
          meta = await getBookMetadata(pathHash);
        } else {
          const all = await listBooks();
          meta = all[0];
        }
        if (!active) return;
        if (!meta) {
          setBook(null);
          setLoading(false);
          return;
        }
        setBook(meta);
        setChapterIndex(0);
        await new CacheManager().touchBookOpened(meta.pathHash);
      } catch (err) {
        if (active) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [pathHash]);

  useEffect(() => {
    if (!book) return;
    let active = true;
    setLoading(true);
    setErrorMsg(null);

    void (async () => {
      try {
        let ch: ChapterRecord | undefined;
        if (book.format === 'epub') {
          ch = await loadEpubChapter(book, chapterIndex);
        } else {
          ch = await getChapter(book.pathHash, chapterIndex);
        }
        if (!active) return;
        setChapter(ch ?? null);
      } catch (err) {
        if (active) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [book, chapterIndex]);

  // Hydrate <img data-asset="..."> elements inside chapter HTML using IndexedDB Blobs.
  useEffect(() => {
    const container = contentRef.current;
    if (!container || !book || !chapter) return;

    let active = true;
    const createdUrls: string[] = [];
    const imgs = container.querySelectorAll<HTMLImageElement>('img[data-asset]');

    imgs.forEach((img) => {
      const assetId = img.getAttribute('data-asset');
      if (!assetId) return;
      void getAsset(book.pathHash, assetId).then((asset) => {
        if (!active || !asset) return;
        const url = URL.createObjectURL(asset.blob);
        createdUrls.push(url);
        img.src = url;
      });
    });

    return () => {
      active = false;
      for (const u of createdUrls) {
        URL.revokeObjectURL(u);
      }
    };
  }, [book, chapter]);

  useEffect(() => {
    if (!activeFootnote) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setActiveFootnote(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeFootnote]);

  if (!book && !loading) {
    return (
      <section class="card" data-testid="reader-view">
        <h1>{t('nav.reader')}</h1>
        <p>{t('reader.noBookSelected')}</p>
        <button type="button" class="primary-btn" onClick={() => navigateTo({ name: 'library' })}>
          {t('reader.backToLibrary')}
        </button>
      </section>
    );
  }

  const handleContentClick = async (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    const fnLink = target?.closest('a[data-footnote]') as HTMLAnchorElement | null;
    if (!fnLink || !book) return;
    e.preventDefault();
    const rawId = fnLink.getAttribute('data-footnote') ?? '';
    const hashFrag = rawId.includes('#') ? rawId.split('#')[1] ?? rawId : rawId;
    const record =
      (await getFootnote(book.pathHash, rawId)) ??
      (await getFootnote(book.pathHash, hashFrag)) ??
      null;
    setActiveFootnote({ id: rawId, record });
  };

  return (
    <div class="reader-preview-shell" data-testid="reader-view">
      {book && (
        <div class="reader-toolbar card">
          <div class="reader-toolbar-left">
            <button type="button" class="nav-btn" onClick={() => navigateTo({ name: 'library' })}>
              {t('reader.backToLibrary')}
            </button>
            <button
              type="button"
              class="nav-btn"
              data-testid="toggle-toc-btn"
              onClick={() => {
                setShowToc((v) => !v);
                setShowInfo(false);
              }}
            >
              {t('reader.toc')}
            </button>
            <button
              type="button"
              class="nav-btn"
              data-testid="toggle-info-btn"
              onClick={() => {
                setShowInfo((v) => !v);
                setShowToc(false);
              }}
            >
              {t('reader.metadata')}
            </button>
          </div>

          <div class="reader-toolbar-right">
            <button
              type="button"
              class="nav-btn"
              data-testid="prev-chapter-btn"
              disabled={chapterIndex <= 0 || loading}
              onClick={() => setChapterIndex((i) => Math.max(0, i - 1))}
            >
              {t('reader.prevChapter')}
            </button>
            <span class="reader-chapter-indicator" data-testid="chapter-indicator">
              {t('reader.chapterOf', {
                current: Math.min(chapterIndex + 1, Math.max(1, book.chapterCount)),
                total: Math.max(1, book.chapterCount),
              })}
            </span>
            <button
              type="button"
              class="nav-btn"
              data-testid="next-chapter-btn"
              disabled={chapterIndex >= book.chapterCount - 1 || loading}
              onClick={() => setChapterIndex((i) => Math.min(book.chapterCount - 1, i + 1))}
            >
              {t('reader.nextChapter')}
            </button>
          </div>
        </div>
      )}

      {book && showToc && (
        <aside class="card" data-testid="toc-panel">
          <h2 style={{ marginTop: 0 }}>{t('reader.toc')}</h2>
          <TocBranch
            items={book.toc}
            currentChapterIndex={chapterIndex}
            onSelect={(idx) => {
              setChapterIndex(idx);
              setShowToc(false);
            }}
          />
        </aside>
      )}

      {book && showInfo && (
        <aside class="card" data-testid="book-info-panel">
          <h2 style={{ marginTop: 0 }}>{book.title}</h2>
          <p>
            <strong>{t('reader.authors')}:</strong>{' '}
            {book.authors.length > 0 ? book.authors.join(', ') : t('reader.authorUnknown')}
          </p>
          <p>
            <strong>{t('reader.format')}:</strong> {book.format.toUpperCase()}
          </p>
          {book.language && (
            <p>
              <strong>{t('reader.language')}:</strong> {book.language}
            </p>
          )}
          {book.series && (
            <p>
              <strong>{t('reader.series')}:</strong> {book.series}
              {book.seriesNumber ? ` #${book.seriesNumber}` : ''}
            </p>
          )}
          {book.year && (
            <p>
              <strong>{t('reader.year')}:</strong> {book.year}
            </p>
          )}
          {book.annotation && (
            <div>
              <strong>{t('reader.annotation')}:</strong>
              <div dangerouslySetInnerHTML={{ __html: book.annotation }} />
            </div>
          )}
        </aside>
      )}

      <article class="card reader-article" lang={book?.language || undefined}>
        {book && (
          <div class="reader-meta-header" data-testid="reader-book-header">
            <span class="muted">
              {book.title} • {book.authors.join(', ') || t('reader.authorUnknown')}
            </span>
            {chapter?.title && <span class="muted">{chapter.title}</span>}
          </div>
        )}

        {loading && <p>{t('reader.loadingChapter')}</p>}
        {errorMsg && <div class="error-banner">{errorMsg}</div>}

        {!loading && !errorMsg && chapter && (
          <div
            ref={contentRef}
            class="reader-prose"
            data-testid="reader-chapter-content"
            onClick={(e) => void handleContentClick(e)}
            dangerouslySetInnerHTML={{ __html: chapter.html || `<p>${t('reader.emptyChapter')}</p>` }}
          />
        )}
      </article>

      {activeFootnote && (
        <div
          class="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('reader.footnotes')}
          data-testid="footnote-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActiveFootnote(null);
          }}
        >
          <div class="modal-dialog card">
            <div class="library-header-row">
              <strong>{activeFootnote.record?.title || t('reader.footnotes')}</strong>
              <button
                type="button"
                class="nav-btn"
                onClick={() => setActiveFootnote(null)}
              >
                {t('reader.footnoteClose')}
              </button>
            </div>
            <div class="footnote-modal-body">
              {activeFootnote.record ? (
                <div dangerouslySetInnerHTML={{ __html: activeFootnote.record.html }} />
              ) : (
                <p>{t('reader.footnoteNotFound', { id: activeFootnote.id })}</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
