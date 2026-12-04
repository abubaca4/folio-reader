import { useEffect, useRef, useState } from 'preact/hooks';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useI18n } from '@/i18n';
import type { IngestResult, ParseProgress, ZipBookEntry } from '@/parsers';
import { importArchiveEntryFromOpfs, importBookStream } from '@/parsers/parserClient';
import { navigateTo } from '@/router/hashRouter';
import { CacheManager, getAsset, listBooks, type StorageBreakdown } from '@/storage';
import type { BookMetadata, ZipCodepage } from '@/types/book';
import { formatBytes } from '@/utils/formatBytes';

interface DevTestBookFile {
  name: string;
  size: number;
  mtime: number;
}

function BookCoverThumb({ book }: { book: BookMetadata }) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    if (!book.coverAssetId) {
      setUrl(null);
      return;
    }
    void getAsset(book.pathHash, book.coverAssetId).then((asset) => {
      if (!active || !asset) return;
      objectUrl = URL.createObjectURL(asset.blob);
      setUrl(objectUrl);
    });
    return () => {
      active = false;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [book.pathHash, book.coverAssetId]);

  if (!url) {
    return (
      <div class="book-cover-placeholder" aria-hidden="true">
        {book.format.toUpperCase()}
      </div>
    );
  }

  return <img src={url} alt="" class="book-cover-img" />;
}

export function LibraryView() {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [books, setBooks] = useState<BookMetadata[]>([]);
  const [storageBreakdown, setStorageBreakdown] = useState<StorageBreakdown>({
    bookCount: 0,
    pinnedBookCount: 0,
    unpinnedBookCount: 0,
    bookCacheBytes: 0,
    unpinnedBookCacheBytes: 0,
    readingStatesCount: 0,
    readingStatesBytes: 0,
    customAssetsCount: 0,
    customAssetsBytes: 0,
    appShellBytes: 0,
    totalBrowserUsageBytes: 0,
    quotaBytes: 0,
    availableBytes: 0,
    persisted: false,
  });
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [devBooks, setDevBooks] = useState<DevTestBookFile[]>([]);
  const [zipCodepage, setZipCodepage] = useState<ZipCodepage>('auto');
  const [isDragging, setIsDragging] = useState(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [archiveChoice, setArchiveChoice] = useState<{
    opfsKey: string;
    archivePath: string;
    archiveName: string;
    entries: ZipBookEntry[];
  } | null>(null);

  const refreshLibrary = async () => {
    const cacheMgr = new CacheManager();
    const [cachedList, breakdown] = await Promise.all([
      listBooks(),
      cacheMgr.getStorageBreakdown(),
    ]);
    setBooks(cachedList);
    setStorageBreakdown(breakdown);
  };

  useEffect(() => {
    void refreshLibrary();
    void (async () => {
      try {
        const res = await fetch('./__dev-test-books/manifest.json');
        if (!res.ok) return;
        const data = (await res.json()) as { files?: DevTestBookFile[] };
        if (Array.isArray(data.files)) {
          setDevBooks(data.files);
        }
      } catch {
        // Dev endpoint is absent in production static builds.
      }
    })();
  }, []);

  const handleIngestResult = async (result: IngestResult, autoOpen: boolean) => {
    if (result.kind === 'archive-directory') {
      setArchiveChoice({
        opfsKey: result.opfsKey,
        archivePath: result.archivePath,
        archiveName: result.archiveName,
        entries: result.entries,
      });
      return;
    }
    await refreshLibrary();
    if (autoOpen) {
      navigateTo({ name: 'reader', pathHash: result.metadata.pathHash });
    }
  };

  const importLocalFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setErrorMsg(null);
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      try {
        const onProgress = (prog: ParseProgress) => {
          setBusyLabel(
            t('library.parsingProgress', { name: file.name, percent: prog.percent })
          );
        };
        onProgress({ stage: 'reading', percent: 0 });
        const result = await importBookStream({
          relativePath: `local/${file.name}`,
          fileName: file.name,
          stream: file.stream(),
          totalSizeHint: file.size,
          zipCodepage,
          onProgress,
        });
        await handleIngestResult(result, files.length === 1);
      } catch (err) {
        setErrorMsg(
          t('library.parseError', {
            message: err instanceof Error ? err.message : String(err),
          })
        );
      } finally {
        setBusyLabel(null);
      }
    }
  };

  const importDevTestBook = async (entry: DevTestBookFile) => {
    setErrorMsg(null);
    try {
      const onProgress = (prog: ParseProgress) => {
        setBusyLabel(
          t('library.parsingProgress', { name: entry.name, percent: prog.percent })
        );
      };
      onProgress({ stage: 'reading', percent: 0 });
      const res = await fetch(`./__dev-test-books/${encodeURIComponent(entry.name)}`);
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }
      const result = await importBookStream({
        relativePath: `test-books/${entry.name}`,
        fileName: entry.name,
        stream: res.body,
        totalSizeHint: entry.size,
        zipCodepage,
        onProgress,
      });
      await handleIngestResult(result, true);
    } catch (err) {
      setErrorMsg(
        t('library.parseError', {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      setBusyLabel(null);
    }
  };

  const handlePickArchiveBook = async (entry: ZipBookEntry) => {
    if (!archiveChoice) return;
    setErrorMsg(null);
    try {
      const result = await importArchiveEntryFromOpfs({
        opfsKey: archiveChoice.opfsKey,
        relativePath: archiveChoice.archivePath,
        fileName: archiveChoice.archiveName,
        zipCodepage,
        archiveEntryIndex: entry.entryIndex,
        onProgress: (prog) => {
          setBusyLabel(
            t('library.parsingProgress', { name: entry.fileName, percent: prog.percent })
          );
        },
      });
      setArchiveChoice(null);
      await handleIngestResult(result, true);
    } catch (err) {
      setErrorMsg(
        t('library.parseError', {
          message: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      setBusyLabel(null);
    }
  };

  const cache = new CacheManager();

  return (
    <div class="library-stack" data-testid="library-view">
      <section class="card">
        <div class="library-header-row">
          <div>
            <h1 style={{ margin: '0 0 4px' }}>{t('library.title')}</h1>
            <p class="muted" style={{ margin: 0 }}>{t('app.tagline')}</p>
          </div>
          <div class="codepage-control">
            <label for="zip-codepage">{t('library.codepageLabel')}</label>
            <select
              id="zip-codepage"
              class="select-control"
              value={zipCodepage}
              onChange={(e) => setZipCodepage((e.target as HTMLSelectElement).value as ZipCodepage)}
            >
              <option value="auto">{t('library.codepageAuto')}</option>
              <option value="utf-8">{t('library.codepageUtf8')}</option>
              <option value="cp866">{t('library.codepageCp866')}</option>
              <option value="windows-1251">{t('library.codepageWin1251')}</option>
            </select>
          </div>
        </div>

        <div
          class={`dropzone ${isDragging ? 'dropzone-active' : ''}`}
          data-testid="book-dropzone"
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            if (e.dataTransfer?.files?.length) {
              void importLocalFiles(e.dataTransfer.files);
            }
          }}
        >
          <strong>{t('library.dropzoneTitle')}</strong>
          <p class="muted" style={{ margin: '6px 0 12px' }}>{t('library.dropzoneSubtitle')}</p>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".fb2,.epub,.zip,.fb2.zip"
            class="sr-only"
            data-testid="file-input"
            onChange={(e) => {
              const input = e.target as HTMLInputElement;
              if (input.files?.length) {
                void importLocalFiles(input.files);
                input.value = '';
              }
            }}
          />
          <button
            type="button"
            class="primary-btn"
            disabled={busyLabel !== null}
            onClick={() => fileInputRef.current?.click()}
          >
            {t('library.chooseFiles')}
          </button>
        </div>

        {busyLabel && (
          <div class="status-banner" role="status" data-testid="parse-progress">
            {busyLabel}
          </div>
        )}

        {errorMsg && (
          <div class="error-banner" role="alert" data-testid="parse-error">
            {errorMsg}
          </div>
        )}

        <div class="storage-summary" data-testid="storage-quota">
          <div>
            <strong>{t('library.storageQuota')}:</strong>{' '}
            <span data-testid="book-cache-size">
              {t('library.storageEstimate', {
                used: formatBytes(storageBreakdown.bookCacheBytes),
                available: formatBytes(storageBreakdown.availableBytes),
              })}
            </span>{' '}
            <span class="muted">
              ({storageBreakdown.persisted ? t('library.storagePersisted') : t('library.storageBestEffort')})
            </span>
          </div>
          <button
            type="button"
            class="nav-btn"
            data-testid="clear-unpinned-cache-btn"
            onClick={() => setShowClearConfirm(true)}
          >
            {t('library.evictOld')}
          </button>
        </div>

        {showClearConfirm && (
          <ConfirmDialog
            title={t('library.clearUnpinnedConfirmTitle')}
            message={
              storageBreakdown.unpinnedBookCount > 0
                ? t('library.clearUnpinnedConfirmBody', {
                    count: storageBreakdown.unpinnedBookCount,
                    size: formatBytes(storageBreakdown.unpinnedBookCacheBytes),
                  })
                : t('library.clearUnpinnedNone')
            }
            confirmLabel={
              storageBreakdown.unpinnedBookCount > 0
                ? t('common.confirm')
                : t('common.close')
            }
            cancelLabel={t('common.cancel')}
            confirmDanger={storageBreakdown.unpinnedBookCount > 0}
            onCancel={() => setShowClearConfirm(false)}
            onConfirm={async () => {
              setShowClearConfirm(false);
              if (storageBreakdown.unpinnedBookCount > 0) {
                await cache.clearUnpinned();
                await refreshLibrary();
              }
            }}
          />
        )}
      </section>

      {archiveChoice && (
        <section class="card" data-testid="archive-picker">
          <div class="library-header-row">
            <h2 style={{ margin: 0 }}>
              {t('library.archiveMultiTitle', { name: archiveChoice.archiveName })}
            </h2>
            <button type="button" class="nav-btn" onClick={() => setArchiveChoice(null)}>
              {t('library.cancelArchive')}
            </button>
          </div>
          <ul class="book-list">
            {archiveChoice.entries.map((entry) => (
              <li key={entry.entryIndex} class="book-row">
                <div class="book-row-info">
                  <div class="book-row-title">{entry.decodedPath}</div>
                  <div class="book-row-meta">
                    {entry.format.toUpperCase()} • {formatBytes(entry.uncompressedSize)}
                  </div>
                </div>
                <button
                  type="button"
                  class="primary-btn"
                  disabled={busyLabel !== null}
                  onClick={() => void handlePickArchiveBook(entry)}
                >
                  {t('library.openSelected')}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section class="card">
        <h2 style={{ marginTop: 0 }}>{t('library.cachedBooks')}</h2>
        {books.length === 0 ? (
          <p class="muted">{t('library.emptyCached')}</p>
        ) : (
          <ul class="book-list" data-testid="cached-books-list">
            {books.map((book) => (
              <li key={book.pathHash} class="book-row" data-testid={`book-row-${book.pathHash}`}>
                <BookCoverThumb book={book} />
                <div class="book-row-info">
                  <div class="book-row-title">{book.title}</div>
                  <div class="book-row-meta">
                    {book.authors.length > 0 ? book.authors.join(', ') : t('reader.authorUnknown')}
                  </div>
                  <div class="book-row-meta">
                    <span>{book.format.toUpperCase()}</span>
                    {' • '}
                    <span>{formatBytes(book.fileSize)}</span>
                    {' • '}
                    <span>{t('library.chaptersCount', { count: book.chapterCount })}</span>
                    {' • '}
                    <span class={book.isPinned ? 'badge-pinned' : 'badge-cached'}>
                      {book.isPinned ? t('library.pinned') : t('library.cached')}
                    </span>
                  </div>
                </div>
                <div class="book-row-actions">
                  <button
                    type="button"
                    class="primary-btn"
                    onClick={() => navigateTo({ name: 'reader', pathHash: book.pathHash })}
                  >
                    {t('common.open')}
                  </button>
                  <button
                    type="button"
                    class="nav-btn"
                    onClick={async () => {
                      await cache.setPinned(book.pathHash, !book.isPinned);
                      await refreshLibrary();
                    }}
                  >
                    {book.isPinned ? t('library.unpin') : t('library.pin')}
                  </button>
                  <button
                    type="button"
                    class="nav-btn"
                    onClick={async () => {
                      await cache.evictBook(book.pathHash);
                      await refreshLibrary();
                    }}
                  >
                    {t('common.delete')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {devBooks.length > 0 && (
        <section class="card" data-testid="dev-test-books">
          <h2 style={{ marginTop: 0 }}>{t('library.devTestBooks')}</h2>
          <ul class="book-list">
            {devBooks.map((entry) => (
              <li key={entry.name} class="book-row">
                <div class="book-row-info">
                  <div class="book-row-title">{entry.name}</div>
                  <div class="book-row-meta">{formatBytes(entry.size)}</div>
                </div>
                <button
                  type="button"
                  class="nav-btn"
                  disabled={busyLabel !== null}
                  data-testid={`dev-import-${entry.name}`}
                  onClick={() => void importDevTestBook(entry)}
                >
                  {t('library.devLoadBook')}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
