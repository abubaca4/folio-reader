import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  CloudIcon,
  DropboxIcon,
  FolderIcon,
  LocalFileIcon,
  MoreVerticalIcon,
  WebDavServerIcon,
} from '@/components/icons';
import { useI18n } from '@/i18n';
import { getPlatform } from '@/platform';
import type { CloudConnectionConfig } from '@/storage/connectionStore';
import { getFolioDB } from '@/storage/db';
import {
  normalizeRelativePosixPath,
  parseSourceUri,
  stripLocalCloudCachePrefix,
} from '@/storage/providers';
import type { BookMetadata } from '@/types/book';

interface Source {
  key: string;
  type: string;
  connectionId?: string;
}

interface Folder {
  children: Map<string, Folder>;
  files: Array<{ book: BookMetadata; source: Source }>;
  sources: Map<string, Source>;
}

const makeFolder = (): Folder => ({ children: new Map(), files: [], sources: new Map() });
const compare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
const BATCH = 60;

function buildTree(books: BookMetadata[]) {
  const root = makeFolder();
  for (const book of books) {
    const uri = book.sourceUri ? parseSourceUri(book.sourceUri) : null;
    const type = uri?.providerType ?? book.sourceId?.split(':')[0] ?? 'local';
    const source = {
      type,
      key: JSON.stringify([type, uri?.accountLabel ?? '', book.sourceId ?? '']),
      connectionId: book.sourceId,
    };
    const relativePath =
      type === 'local'
        ? normalizeRelativePosixPath(book.relativePath).replace(/^local\//, '')
        : stripLocalCloudCachePrefix(uri?.relativePath ?? book.relativePath);
    let folder = root;
    folder.sources.set(source.key, source);
    for (const name of relativePath.split('::')[0]!.split('/').slice(0, -1)) {
      let child = folder.children.get(name);
      if (!child) {
        child = makeFolder();
        folder.children.set(name, child);
      }
      child.sources.set(source.key, source);
      folder = child;
    }
    folder.files.push({ book, source });
  }
  return root;
}

async function findAvailable(books: BookMetadata[], signal: AbortSignal): Promise<BookMetadata[]> {
  const { fileStore } = getPlatform();
  const available: BookMetadata[] = [];
  // Bound concurrent OPFS handles. Legacy text imports may contain only derived chapters.
  for (let index = 0; index < books.length && !signal.aborted; index += 12) {
    const batch = books.slice(index, index + 12);
    const present = await Promise.all(
      batch.map(async (book) =>
        book.opfsKey
          ? fileStore.exists(book.opfsKey).catch(() => false)
          : Boolean(await (await getFolioDB()).count('chapters', [book.pathHash, 0]))
      )
    );
    available.push(...batch.filter((_, itemIndex) => present[itemIndex]));
  }
  return available;
}

interface Props {
  books: BookMetadata[];
  connections: CloudConnectionConfig[];
  path: string;
  onNavigate: (path: string | null) => void;
  onOpen: (book: BookMetadata) => void;
  onActions: (book: BookMetadata) => void;
  onReady: () => void;
}

export function CachedBooksView({
  books,
  connections,
  path,
  onNavigate,
  onOpen,
  onActions,
  onReady,
}: Props) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<{ books: BookMetadata[]; available: BookMetadata[] }>();
  const [limit, setLimit] = useState(BATCH);
  useEffect(() => setLimit(BATCH), [path]);
  useEffect(() => {
    const controller = new AbortController();
    void findAvailable(books, controller.signal)
      .then((available) => {
        if (!controller.signal.aborted) setSnapshot({ books, available });
      })
      .catch(() => {
        if (!controller.signal.aborted) setSnapshot({ books, available: [] });
      });
    return () => controller.abort();
  }, [books]);
  const ready = snapshot?.books === books;
  useEffect(() => {
    if (ready) onReady();
  }, [ready, onReady]);
  const root = useMemo(() => buildTree(snapshot?.available ?? []), [snapshot]);
  const parts = path.split('/').filter(Boolean);
  let folder = root;
  for (const name of parts) folder = folder.children.get(name) ?? makeFolder();
  const names = [...folder.children.keys()].sort(compare);
  const files = [...folder.files].sort(
    (a, b) =>
      compare(a.book.title, b.book.title) ||
      compare(a.source.key, b.source.key) ||
      compare(a.book.pathHash, b.book.pathHash)
  );
  const labels = getSourceLabels(folder, connections, t);
  const renderSource = (source: Source) => (
    <CachedBookSource type={source.type} label={labels.get(source.key)} />
  );
  return (
    <section
      class="card cached-books-view"
      aria-labelledby="cached-books-heading"
      data-testid="cached-books-view"
    >
      <header class="cached-books-header">
        <button
          type="button"
          class="nav-btn"
          data-testid="cached-folder-up"
          onClick={() => onNavigate(parts.length ? parts.slice(0, -1).join('/') : null)}
        >
          ← {t('library.back')}
        </button>
        <h1 id="cached-books-heading">{t('library.cachedBooksView')}</h1>
        {folder.sources.size === 1 && renderSource(folder.sources.values().next().value!)}
      </header>
      <CachedBreadcrumbs parts={parts} onNavigate={onNavigate} />
      {!ready && !snapshot && <p role="status">{t('common.loading')}</p>}
      {ready && names.length + files.length === 0 && (
        <p class="muted">{t('library.emptyCachedBooks')}</p>
      )}
      {names.length + files.length > 0 && (
        <CachedFolderContents
          entries={{ names, files, sourceCount: folder.sources.size }}
          limit={limit}
          path={path}
          renderSource={renderSource}
          onNavigate={onNavigate}
          onOpen={onOpen}
          onActions={onActions}
        />
      )}
      {limit < names.length + files.length && (
        <button type="button" class="nav-btn" onClick={() => setLimit((value) => value + BATCH)}>
          {t('library.cachedShowMore')}
        </button>
      )}
    </section>
  );
}

function getSourceLabels(
  folder: Folder,
  connections: Props['connections'],
  t: ReturnType<typeof useI18n>['t']
) {
  const labels = new Map<string, string>();
  const groups = new Map<string, Source[]>();
  for (const source of folder.sources.values()) {
    const display = connections
      .find((item) => item.sourceId === source.connectionId)
      ?.displayName.trim();
    const provider =
      source.type === 'webdav'
        ? 'WebDAV'
        : source.type === 'onedrive'
          ? 'OneDrive'
          : source.type === 'dropbox'
            ? 'Dropbox'
            : source.type === 'local'
              ? t('library.sourceLocalBadge')
              : t('library.sourceCloudBadge');
    const name = display && !/[:/\\@]/.test(display) ? display : provider;
    const group = groups.get(name) ?? [];
    group.push(source);
    groups.set(name, group);
  }
  for (const [name, group] of groups) {
    group.sort((a, b) => compare(a.key, b.key));
    group.forEach((source, index) =>
      labels.set(
        source.key,
        group.length === 1 ? name : t('library.cachedSourceNumber', { name, number: index + 1 })
      )
    );
  }
  return labels;
}

function CachedBookSource({ type, label }: { type: string; label: string | undefined }) {
  const Icon =
    type === 'webdav'
      ? WebDavServerIcon
      : type === 'dropbox'
        ? DropboxIcon
        : type === 'local'
          ? LocalFileIcon
          : CloudIcon;
  return (
    <span class="cached-book-source">
      <Icon className="ui-icon" />
      {label}
    </span>
  );
}

function CachedBreadcrumbs({
  parts,
  onNavigate,
}: {
  parts: string[];
  onNavigate: Props['onNavigate'];
}) {
  const { t } = useI18n();
  if (parts.length === 0) return null;
  return (
    <nav class="cloud-breadcrumbs" aria-label={t('library.cachedBookFolders')}>
      <button type="button" class="cloud-crumb-btn" onClick={() => onNavigate('')}>
        {t('library.cachedBooksView')}
      </button>
      {parts.map((part, index) => (
        <button
          key={index}
          type="button"
          class="cloud-crumb-btn"
          aria-current={index === parts.length - 1 ? 'location' : undefined}
          onClick={() => onNavigate(parts.slice(0, index + 1).join('/'))}
        >
          {part}
        </button>
      ))}
    </nav>
  );
}

function CachedFolderContents({
  entries,
  limit,
  path,
  renderSource,
  onNavigate,
  onOpen,
  onActions,
}: {
  entries: { names: string[]; files: Folder['files']; sourceCount: number };
  limit: number;
  path: string;
  renderSource: (source: Source) => ComponentChildren;
  onNavigate: Props['onNavigate'];
  onOpen: Props['onOpen'];
  onActions: Props['onActions'];
}) {
  const { t } = useI18n();
  const { names, files, sourceCount } = entries;
  return (
    <ul class="book-list">
      {names.slice(0, limit).map((name) => (
        <li key={name}>
          <button
            type="button"
            class="nav-btn cached-folder-button"
            data-testid="cached-folder"
            onClick={() => onNavigate(path ? path + '/' + name : name)}
          >
            <FolderIcon className="ui-icon" />
            {name}
          </button>
        </li>
      ))}
      {files.slice(0, Math.max(0, limit - names.length)).map(({ book, source }) => (
        <li
          class="book-row cached-file-row"
          key={book.pathHash}
          data-testid={'cached-file-' + book.pathHash}
        >
          <button
            type="button"
            class="recent-book-open"
            title={book.title}
            onClick={() => onOpen(book)}
          >
            <span class="book-row-title">{book.title}</span>
            {book.fileName !== book.title && <span class="book-row-meta">{book.fileName}</span>}
            {sourceCount > 1 && renderSource(source)}
          </button>
          <button
            type="button"
            class="nav-btn icon-only-btn"
            aria-haspopup="dialog"
            aria-label={t('library.bookActionsMenu')}
            onClick={() => onActions(book)}
          >
            <MoreVerticalIcon className="ui-icon" />
          </button>
        </li>
      ))}
    </ul>
  );
}
