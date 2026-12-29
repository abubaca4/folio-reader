import type { BookMetadata } from '@/types/book';
import { useRef } from 'preact/hooks';
import { type BookSourceProvider, type CloudFileEntry } from '@/storage/providers';
import { type ProgressIndexEntry } from '@/sync';

import {
  CloudBrowserBreadcrumbs,
  CloudBrowserDropzone,
  CloudSearchStatuses,
  CloudUploadStatuses,
} from './browser/CloudBrowserPanels';
import { CloudBrowserDialogs } from './browser/CloudBrowserDialogs';
import { CloudBrowserEntries } from './browser/CloudBrowserEntries';
import { CloudBrowserHeader } from './browser/CloudBrowserHeader';
import { CloudBrowserToolbar } from './browser/CloudBrowserToolbar';
import { useCloudEntryRenderers } from './browser/cloudEntryRenderers';
import { useCloudDisplayPreferences } from './browser/cloudDisplayPreferences';
import { useCloudBrowserCatalog } from './browser/useCloudBrowserCatalog';
import { useCloudBrowserSearch, useCloudDirectoryHistory } from './browser/useCloudBrowserSearch';
import { getParentCloudPath, useCloudDirectory } from './browser/useCloudDirectory';
import { useCloudEntryMetadata } from './browser/useCloudEntryMetadata';
import { useCloudFileActions } from './browser/useCloudFileActions';
import { useCloudUpload } from './browser/useCloudUpload';
import { useVisibleCloudEntries } from './browser/useVisibleCloudEntries';
export {
  readSavedCloudViewMode,
  readSavedCloudSort,
  resetSavedCloudViewModeForTests,
  sortCloudEntries,
} from './browser/cloudDisplayPreferences';
export { SEARCH_CACHE_TTL_MS } from './browser/search/crawlCloudSubfolders';

export interface CloudBrowserViewProps {
  sourceProvider: BookSourceProvider;
  cachedBooks: BookMetadata[];
  progressIndex: readonly ProgressIndexEntry[];
  busy: boolean;
  initialPath?: string;
  partialRefreshNonce?: number;
  lookupHint?: string | null;
  onBack: () => void;
  onDirectoryNavigate?: () => void;
  onOpenCloudBook: (entry: CloudFileEntry) => void;
  onCacheOrPinCloudBook: (entry: CloudFileEntry, cachedMeta?: BookMetadata) => void;
  onLibraryRefresh?: () => void;
}

export function CloudBrowserView({
  sourceProvider,
  cachedBooks,
  progressIndex,
  busy,
  initialPath = '',
  partialRefreshNonce = 0,
  lookupHint,
  onBack,
  onDirectoryNavigate,
  onOpenCloudBook,
  onCacheOrPinCloudBook,
  onLibraryRefresh,
}: CloudBrowserViewProps) {
  const sourceProviderRef = useRef(sourceProvider);
  sourceProviderRef.current = sourceProvider;
  const canWrite = Boolean(sourceProvider.canWrite);
  const prefs = useCloudDisplayPreferences();
  const directory = useCloudDirectory(sourceProviderRef, onDirectoryNavigate);
  const catalog = useCloudBrowserCatalog(sourceProviderRef);
  const search = useCloudBrowserSearch({
    sourceProviderRef,
    initialPath,
    directory,
    catalog,
    sortState: prefs.sortState,
  });
  useCloudDirectoryHistory(sourceProvider.sourceId, directory.loadDirectory);
  const list = useVisibleCloudEntries({
    directory,
    search,
    prefs,
    sourceId: sourceProvider.sourceId,
    initialPath,
  });
  const metadata = useCloudEntryMetadata({
    sourceProvider,
    cachedBooks,
    progressIndex,
    partialRefreshNonce,
    displayedEntries: list.displayedEntries,
    catalogByLowerPath: catalog.catalogByLowerPath,
  });
  const { cachedByRelativePath } = metadata;
  const { setCatalogStatusMsg } = catalog;
  const upload = useCloudUpload({
    sourceProviderRef,
    directory,
    cachedByRelativePath,
    progressIndex,
    onLibraryRefresh,
    setCatalogStatusMsg,
  });
  const actions = useCloudFileActions({ directory, sourceProvider, canWrite, setCatalogStatusMsg });
  const { renderEntryActions } = useCloudEntryRenderers({
    canWrite,
    busy,
    onCacheOrPinCloudBook,
    actions,
  });

  const { handleEntryClick, handleHeaderBackClick } = cloudNavigation(
    directory,
    search,
    onOpenCloudBook,
    onBack
  );
  return (
    <CloudBrowserContent
      sourceProvider={sourceProvider}
      canWrite={canWrite}
      upload={upload}
      directory={directory}
      search={search}
      catalog={catalog}
      prefs={prefs}
      list={list}
      metadata={metadata}
      actions={actions}
      renderEntryActions={renderEntryActions}
      handleEntryClick={handleEntryClick}
      handleHeaderBackClick={handleHeaderBackClick}
      lookupHint={lookupHint}
      onLibraryRefresh={onLibraryRefresh}
      onCacheOrPinCloudBook={onCacheOrPinCloudBook}
    />
  );
}
function CloudBrowserContent({
  sourceProvider,
  canWrite,
  upload,
  directory,
  search,
  catalog,
  prefs,
  list,
  metadata,
  actions,
  renderEntryActions,
  handleEntryClick,
  handleHeaderBackClick,
  lookupHint,
  onLibraryRefresh,
  onCacheOrPinCloudBook,
}: Pick<
  CloudBrowserViewProps,
  'sourceProvider' | 'lookupHint' | 'onLibraryRefresh' | 'onCacheOrPinCloudBook'
> & {
  canWrite: boolean;
  upload: ReturnType<typeof useCloudUpload>;
  directory: ReturnType<typeof useCloudDirectory>;
  search: ReturnType<typeof useCloudBrowserSearch>;
  catalog: ReturnType<typeof useCloudBrowserCatalog>;
  prefs: ReturnType<typeof useCloudDisplayPreferences>;
  list: ReturnType<typeof useVisibleCloudEntries>;
  metadata: ReturnType<typeof useCloudEntryMetadata>;
  actions: ReturnType<typeof useCloudFileActions>;
  renderEntryActions: ReturnType<typeof useCloudEntryRenderers>['renderEntryActions'];
  handleEntryClick: (entry: CloudFileEntry) => void;
  handleHeaderBackClick: () => void;
}) {
  const { cachedByRelativePath } = metadata;
  return (
    <CloudBrowserDropzone canWrite={canWrite} upload={upload}>
      <CloudBrowserHeader
        sourceProvider={sourceProvider}
        directory={directory}
        search={search}
        catalog={catalog}
        upload={upload}
        actions={actions}
        handleHeaderBackClick={handleHeaderBackClick}
      />
      <CloudUploadStatuses
        canWrite={canWrite}
        catalog={catalog}
        upload={upload}
        lookupHint={lookupHint}
      />
      <CloudBrowserToolbar
        search={search}
        prefs={prefs}
        hasIndexedCatalog={catalog.hasIndexedCatalog}
      />
      <CloudBrowserBreadcrumbs directory={directory} search={search} />
      <CloudSearchStatuses directory={directory} search={search} />
      <CloudBrowserEntries
        directory={directory}
        list={list}
        prefs={prefs}
        metadata={metadata}
        handleEntryClick={handleEntryClick}
        renderEntryActions={renderEntryActions}
      />
      <CloudBrowserDialogs
        sourceProvider={sourceProvider}
        actions={actions}
        upload={upload}
        cachedByRelativePath={cachedByRelativePath}
        onLibraryRefresh={onLibraryRefresh}
        onCacheOrPinCloudBook={onCacheOrPinCloudBook}
      />
    </CloudBrowserDropzone>
  );
}

function cloudNavigation(
  { currentPath, loadDirectory }: ReturnType<typeof useCloudDirectory>,
  search: ReturnType<typeof useCloudBrowserSearch>,
  onOpenCloudBook: CloudBrowserViewProps['onOpenCloudBook'],
  onBack: CloudBrowserViewProps['onBack']
) {
  function handleEntryClick(entry: CloudFileEntry) {
    if (!entry.isFolder) return onOpenCloudBook(entry);
    search.clearFolderSearch();
    void loadDirectory(entry.relativePath, {
      folderMeta: { eTag: entry.eTag, mtime: entry.mtime },
      historyMode: 'push',
    });
  }
  function handleHeaderBackClick() {
    if (currentPath === '') return onBack();
    search.clearFolderSearch();
    void loadDirectory(getParentCloudPath(currentPath), { historyMode: 'push' });
  }

  return { handleEntryClick, handleHeaderBackClick };
}
