import { useEffect, useRef, useState } from 'preact/hooks';
import { editTextEncoding } from '@/parsers/refresh/reparse';
import { forgetPdfPassword, recallPdfPassword } from '@/parsers/pdfPassword';
import { useI18n } from '@/i18n';
import { useOverlayBackHandler } from '@/router/overlayHistory';
import { getAsset, getCoverThumbnail, subscribeCoverThumbnailsUpdated } from '@/storage';
import type { DocumentLayout } from '@/reader/session/documentLayout';
import { buildCleanSourceUri } from '@/sync/localHistory';
import { displaySourcePath } from '@/storage/providers';
import type { BookMetadata } from '@/types/book';
import { formatBytes } from '@/utils/formatBytes';
import { DocumentLayoutProperty } from '../documentLayout/DocumentLayoutProperty';

type HistoryOnlyBook = Pick<
  BookMetadata,
  'pathHash' | 'relativePath' | 'title' | 'authors' | 'syncBookId' | 'archiveInnerPath'
> & {
  cached: false;
  format: string;
  fileSize?: number;
};

export interface BookPropertiesModalProps {
  book: BookMetadata | HistoryOnlyBook;
  onTogglePin: () => void;
  beforeEncodingChange?: () => Promise<void>;
  onEncodingChange?: (book: BookMetadata) => void;
  onDocumentLayoutChange?: (layout: DocumentLayout) => void;
  onClose: () => void;
}

function PropertiesCover({
  book,
  url,
  onExpand,
  onError,
}: {
  book: Pick<BookMetadata, 'title'> & { format: string };
  url: string | null;
  onExpand: () => void;
  onError: (url: string) => void;
}) {
  const { t } = useI18n();
  if (!url) {
    return (
      <div class="book-cover-placeholder properties-cover properties-cover-placeholder">
        {book.format.toUpperCase()}
      </div>
    );
  }
  return (
    <button
      type="button"
      class="properties-cover-btn"
      data-testid="properties-cover-btn"
      aria-label={t('reader.viewCoverFullscreen')}
      onClick={onExpand}
    >
      <img
        key={url}
        src={url}
        alt={book.title}
        class="properties-cover"
        onError={() => onError(url)}
      />
    </button>
  );
}

function SavedPdfPassword({ pathHash }: { pathHash: string }) {
  const { t } = useI18n();
  const [password, setPassword] = useState(() => recallPdfPassword(pathHash));
  if (password === undefined) return null;
  return (
    <>
      <dt>{t('pdf.passwordSaved')}</dt>
      <dd>
        <input
          type="text"
          class="text-input"
          readOnly
          value={password}
          aria-label={t('pdf.passwordSaved')}
          data-testid="properties-pdf-password"
        />{' '}
        <button
          type="button"
          class="nav-btn"
          data-testid="properties-pdf-password-forget"
          onClick={() => {
            forgetPdfPassword(pathHash);
            setPassword(undefined);
          }}
        >
          {t('pdf.passwordForget')}
        </button>
      </dd>
    </>
  );
}

export function BookPropertiesModal({
  book,
  onTogglePin,
  beforeEncodingChange,
  onEncodingChange,
  onDocumentLayoutChange,
  onClose,
}: BookPropertiesModalProps) {
  const { t } = useI18n();
  const local = 'cached' in book ? undefined : book;
  const path = local?.sourceId ? buildCleanSourceUri(local) : book.relativePath;
  const displayPath = local?.archiveDisplayPath
    ? `${displaySourcePath(path.split('::', 1)[0]!)}::${local.archiveDisplayPath}`
    : displaySourcePath(
        book.archiveInnerPath && !path.includes('::') ? `${path}::${book.archiveInnerPath}` : path
      );
  const [coverUrl, setCoverUrl] = useState<string | null>(null);
  const [coverExpanded, setCoverExpanded] = useState(false);
  const { pending, editing, failed, changeEncoding } = useEncodingEditor(
    book.pathHash,
    local,
    beforeEncodingChange,
    onEncodingChange
  );

  useOverlayBackHandler(Boolean(coverExpanded && coverUrl), () => setCoverExpanded(false));

  useLoadCover(book, local?.coverAssetId, setCoverUrl);

  usePropertiesEscape({ coverExpanded, setCoverExpanded, pending, onClose });

  return (
    <>
      <div
        class="modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label={t('reader.metadata')}
        data-testid="book-info-panel"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div class="modal-dialog card properties-modal-dialog">
          <div class="modal-header-row">
            <strong>{t('reader.metadata')}</strong>
            <button type="button" class="nav-btn" aria-label={t('common.close')} onClick={onClose}>
              ×
            </button>
          </div>

          <div class="modal-scroll-body">
            <PropertiesHero
              book={book}
              coverUrl={coverUrl}
              pinned={local?.isPinned}
              onTogglePin={onTogglePin}
              expand={() => setCoverExpanded(true)}
              onImageError={(url) => {
                URL.revokeObjectURL(url);
                setCoverUrl((current) => (current === url ? null : current));
                setCoverExpanded(false);
              }}
            />

            <BookPropertyDetails
              book={book}
              local={local}
              displayPath={displayPath}
              editing={editing}
              failed={failed}
              changeEncoding={changeEncoding}
              onDocumentLayoutChange={onDocumentLayoutChange}
            />

            {local?.annotation && (
              <div class="properties-annotation">
                <strong>{t('reader.annotation')}</strong>
                <div dangerouslySetInnerHTML={{ __html: local.annotation }} />
              </div>
            )}
          </div>
        </div>
      </div>

      {coverExpanded && coverUrl && (
        <div
          class="cover-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={book.title}
          data-testid="cover-lightbox"
          onClick={() => setCoverExpanded(false)}
        >
          <img src={coverUrl} alt={book.title} class="cover-lightbox-img" />
        </div>
      )}
    </>
  );
}

function useLoadCover(
  book: BookPropertiesModalProps['book'],
  coverAssetId: string | undefined,
  setCoverUrl: (url: string | null) => void
) {
  const [thumbRev, setThumbRev] = useState(0);
  useEffect(() => {
    return subscribeCoverThumbnailsUpdated(() => {
      setThumbRev((r) => r + 1);
    });
  }, []);

  useEffect(() => {
    let active = true;
    let url: string | null = null;
    const load = async () => {
      if (coverAssetId) {
        const asset = await getAsset(book.pathHash, coverAssetId);
        if (!active) return;
        if (asset?.blob) {
          url = URL.createObjectURL(asset.blob);
          setCoverUrl(url);
          return;
        }
      }
      if (book.syncBookId) {
        const thumb = await getCoverThumbnail(book.syncBookId);
        if (!active) return;
        if (thumb?.blob) {
          url = URL.createObjectURL(thumb.blob);
          setCoverUrl(url);
          return;
        }
      }
      if (active) {
        setCoverUrl(null);
      }
    };
    void load();
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [book.pathHash, coverAssetId, book.syncBookId, thumbRev, setCoverUrl]);
}

function useEncodingEditor(
  pathHash: string,
  local: BookMetadata | undefined,
  beforeEncodingChange: BookPropertiesModalProps['beforeEncodingChange'],
  onEncodingChange: BookPropertiesModalProps['onEncodingChange']
) {
  const pending = useRef<AbortController | null>(null);
  const [editing, setEditing] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => () => pending.current?.abort(), [pathHash]);

  async function changeEncoding() {
    if (pending.current || !local) return;
    const controller = new AbortController();
    pending.current = controller;
    setEditing(true);
    setFailed(false);
    try {
      await beforeEncodingChange?.();
      const updated = await editTextEncoding(local, controller.signal);
      if (!controller.signal.aborted) onEncodingChange?.(updated);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setFailed(true);
    } finally {
      pending.current = null;
      setEditing(false);
    }
  }
  return { pending, editing, failed, changeEncoding };
}

function PropertiesHero({
  book,
  coverUrl,
  pinned,
  onTogglePin,
  expand,
  onImageError,
}: Pick<BookPropertiesModalProps, 'book' | 'onTogglePin'> & {
  coverUrl: string | null;
  pinned?: boolean;
  expand: () => void;
  onImageError: (url: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div class="properties-hero">
      <PropertiesCover book={book} url={coverUrl} onExpand={expand} onError={onImageError} />
      <div class="properties-hero-meta">
        <h2 style={{ margin: '0 0 6px' }}>{book.title}</h2>
        <p class="muted" style={{ margin: '0 0 8px' }}>
          {book.authors.length > 0 ? book.authors.join(', ') : t('reader.authorUnknown')}
        </p>
        <button
          type="button"
          class="nav-btn"
          data-testid="properties-pin-btn"
          onClick={onTogglePin}
        >
          {pinned ? t('library.unpin') : t('library.pin')}
        </button>
      </div>
    </div>
  );
}

function BookPropertyDetails({
  book,
  local,
  displayPath,
  editing,
  failed,
  changeEncoding,
  onDocumentLayoutChange,
}: Pick<BookPropertiesModalProps, 'book' | 'onDocumentLayoutChange'> & {
  local?: BookMetadata;
  displayPath: string;
  editing: boolean;
  failed: boolean;
  changeEncoding: () => Promise<void>;
}) {
  const { t } = useI18n();
  return (
    <dl class="properties-dl">
      <dt>{t('reader.format')}</dt>
      <dd>{book.format.toUpperCase()}</dd>

      {local?.format === 'txt' && local.opfsKey && local.textEncoding && (
        <>
          <dt>{t('encoding.title')}</dt>
          <dd>
            <button
              type="button"
              class="nav-btn"
              data-testid="properties-encoding-btn"
              disabled={editing}
              onClick={changeEncoding}
            >
              {local.textEncoding.toUpperCase()} · {t('encoding.change')}
            </button>
            {failed && <p role="alert">{t('encoding.failed')}</p>}
          </dd>
        </>
      )}

      {local && <DocumentLayoutProperty book={local} onChange={onDocumentLayoutChange} />}

      {book.format === 'pdf' && <SavedPdfPassword key={book.pathHash} pathHash={book.pathHash} />}

      <dt>{t('reader.fileSize')}</dt>
      <dd data-testid="properties-file-size">
        {book.fileSize && book.fileSize > 0 ? formatBytes(book.fileSize) : t('reader.sizeUnknown')}
      </dd>

      <dt>{t('reader.filePath')}</dt>
      <dd data-testid="properties-file-path">{displayPath}</dd>

      <dt>{t('reader.cacheStatus')}</dt>
      <dd data-testid="properties-cache-status">
        {!local
          ? t('library.notCached')
          : local.isPinned
            ? t('library.pinned')
            : t('library.cached')}
      </dd>

      {local && <BibliographicDetails book={local} />}
    </dl>
  );
}

function usePropertiesEscape({
  coverExpanded,
  setCoverExpanded,
  pending,
  onClose,
}: {
  coverExpanded: boolean;
  setCoverExpanded: (expanded: boolean) => void;
  pending: { current: AbortController | null };
  onClose: () => void;
}) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !pending.current &&
        !(e.target instanceof Element && e.target.closest('dialog[open]'))
      ) {
        e.preventDefault();
        e.stopPropagation();
        if (coverExpanded) {
          setCoverExpanded(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [coverExpanded, setCoverExpanded, pending, onClose]);
}

function BibliographicDetails({ book }: { book: BookMetadata }) {
  const { t } = useI18n();
  return (
    <>
      {book.language && (
        <>
          <dt>{t('reader.language')}</dt>
          <dd>{book.language}</dd>
        </>
      )}

      {book.year && (
        <>
          <dt>{t('reader.year')}</dt>
          <dd>{book.year}</dd>
        </>
      )}

      {book.series && (
        <>
          <dt>{t('reader.series')}</dt>
          <dd>
            {book.series}
            {book.seriesNumber ? ` #${book.seriesNumber}` : ''}
          </dd>
        </>
      )}

      {book.genres.length > 0 && (
        <>
          <dt>{t('reader.genres')}</dt>
          <dd>{book.genres.join(', ')}</dd>
        </>
      )}
    </>
  );
}
