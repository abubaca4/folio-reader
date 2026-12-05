import 'fake-indexeddb/auto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { h, render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HeavyComputeAdapter, LocalFileStore } from '@/platform/types';
import {
  clearSyncQueue,
  getBookMetadata,
  getBookState,
  getConnectionStore,
  putBookMetadata,
  putBookState,
  resetConnectionStoreForTests,
  resetFolioDBForTests,
} from '@/storage';
import type { BookSourceProvider, CloudFileEntry, SyncProvider } from '@/storage/providers';
import {
  configureCloudSyncEngine,
  resetCloudSyncEngineForTests,
  type SourceCatalogFile,
  type ProgressIndexEntry,
} from '@/sync';
import type { BookMetadata } from '@/types/book';
import { CloudBrowserView } from './library/CloudBrowserView';
import { LibraryView } from './LibraryView';

function createMemoryFileStore(): LocalFileStore {
  const files = new Map<string, Uint8Array>();
  return {
    async writeFromStream(key, stream) {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(new Uint8Array(value));
          total += value.byteLength;
        }
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      files.set(key, merged);
      return total;
    },
    async writeBytes(key, data) {
      files.set(key, new Uint8Array(data));
    },
    async getFile(key) {
      const val = files.get(key);
      if (!val) return null;
      const copy = new Uint8Array(val.byteLength);
      copy.set(val);
      return new Blob([copy.buffer]);
    },
    async exists(key) {
      return files.has(key);
    },
    async getSize(key) {
      return files.get(key)?.byteLength ?? 0;
    },
    async deleteFile(key) {
      files.delete(key);
    },
    async listKeys() {
      return Array.from(files.keys());
    },
  };
}

const nodeCompute: HeavyComputeAdapter = {
  async sha256Hex(input) {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  },
  async gzipCompress(data) {
    return new Uint8Array(gzipSync(data));
  },
  async gzipDecompress(data) {
    return new Uint8Array(gunzipSync(data));
  },
};

function makeBook(overrides: Partial<BookMetadata> = {}): BookMetadata {
  return {
    pathHash: 'book-hash-1',
    relativePath: 'local/Dune.fb2',
    fileName: 'Dune.fb2',
    format: 'fb2',
    title: 'Dune',
    authors: ['Frank Herbert'],
    genres: ['sci-fi'],
    chapterCount: 4,
    totalChars: 12000,
    fileSize: 2048,
    parserVersion: 1,
    isPinned: false,
    lastOpenedAt: 5000,
    addedAt: 1000,
    toc: [],
    ...overrides,
  };
}

describe('Phase 4.2b Recent-First Library, Drawer, Context Menu & Cloud Browser', () => {
  let host: HTMLDivElement;

  beforeEach(async () => {
    resetFolioDBForTests();
    resetConnectionStoreForTests();
    resetCloudSyncEngineForTests();
    await clearSyncQueue();
    window.location.hash = '#/library';
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    render(null, host);
    host.remove();
    resetCloudSyncEngineForTests();
    resetConnectionStoreForTests();
  });

  it('renders recent-first rows (cached green badge + cloud source icon), tap-to-open, pin icon, and context menu actions', async () => {
    const syncFiles = new Map<string, Uint8Array>();
    const progressEntries: ProgressIndexEntry[] = [
      {
        bookId: 'bk_cloud_only',
        contentHash: 'ch-cloud',
        pathSuffix: 'books/hyperion.epub',
        fileName: 'Hyperion.epub',
        sourceUri: 'alex@dropbox:/BOOKS/Hyperion.epub',
        providerHashes: { dropbox: 'dbx-hyperion' },
        title: 'Hyperion',
        author: 'Dan Simmons',
        p: 37.5,
        t: 9000,
      },
    ];
    syncFiles.set(
      'progress-index.json.gz',
      new Uint8Array(gzipSync(new TextEncoder().encode(JSON.stringify(progressEntries))))
    );

    const mockSyncProvider: SyncProvider = {
      providerType: 'dropbox',
      displayName: 'Mock Sync',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async readSyncFile(p) {
        return syncFiles.get(p) ?? null;
      },
      async writeSyncFile(p, d) {
        syncFiles.set(p, new Uint8Array(d));
      },
      async deleteSyncFile(p) {
        syncFiles.delete(p);
      },
    };

    configureCloudSyncEngine({
      getSyncProvider: () => mockSyncProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
    });

    await putBookMetadata(makeBook({ pathHash: 'local-dune', title: 'Dune', lastOpenedAt: 8000 }));
    await putBookState({ pathHash: 'local-dune', updatedAt: 8000, percent: 64.2 });

    render(h(LibraryView, {}), host);
    await new Promise((r) => setTimeout(r, 60));

    // Slim cache bar + Recent Books header + both local cached and cloud-only rows present
    expect(host.querySelector('[data-testid="storage-quota"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="book-row-local-dune"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="book-row-cloud:bk_cloud_only"]')).not.toBeNull();
    expect(
      host.querySelector('[data-testid="book-row-local-dune"] [data-testid="book-status-cached"]')
    ).not.toBeNull();
    expect(
      host.querySelector(
        '[data-testid="book-row-cloud:bk_cloud_only"] [data-testid="book-status-cloud"]'
      )
    ).not.toBeNull();

    // No separate "Open" or "Delete" text buttons on rows
    const rowButtons = Array.from(
      host.querySelectorAll('[data-testid="book-row-local-dune"] button')
    ).map((b) => b.textContent?.trim());
    expect(rowButtons).not.toContain('Open');
    expect(rowButtons).not.toContain('Delete');

    // Pin icon button toggles pinned state cleanly without navigating
    const pinBtn = host.querySelector('[data-testid="pin-btn-local-dune"]') as HTMLButtonElement;
    pinBtn.click();
    await new Promise((r) => setTimeout(r, 40));
    expect((await getBookMetadata('local-dune'))?.isPinned).toBe(true);
    expect(window.location.hash).toBe('#/library');

    // Context menu -> Remove from cache deletes cached metadata but preserves BookStateRecord
    (host.querySelector('[data-testid="context-btn-local-dune"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(host.querySelector('[data-testid="book-context-menu"]')).not.toBeNull();

    (host.querySelector('[data-testid="ctx-remove-cache"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 40));
    expect(await getBookMetadata('local-dune')).toBeUndefined();
    expect(await getBookState('local-dune')).toBeDefined();

    // Tap-to-open directly navigates to Reader for a cached book
    await putBookMetadata(makeBook({ pathHash: 'tap-open-book', title: 'Solaris', lastOpenedAt: 9500 }));
    render(null, host);
    render(h(LibraryView, {}), host);
    await new Promise((r) => setTimeout(r, 50));
    (host.querySelector('[data-testid="book-row-tap-open-book"]') as HTMLElement).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(window.location.hash).toBe('#/reader/tap-open-book');

    // Re-open Library and verify Remove from history removes cache AND BookStateRecord
    window.location.hash = '#/library';
    await putBookState({ pathHash: 'tap-open-book', updatedAt: 9500, percent: 15 });
    render(null, host);
    render(h(LibraryView, {}), host);
    await new Promise((r) => setTimeout(r, 50));
    (host.querySelector('[data-testid="context-btn-tap-open-book"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    (host.querySelector('[data-testid="ctx-remove-history"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 50));
    expect(await getBookMetadata('tap-open-book')).toBeUndefined();
    expect(await getBookState('tap-open-book')).toBeUndefined();
  });

  it('opens Library Side Drawer with Open from file/cloud, ZIP codepage, and capability badges', async () => {
    const store = getConnectionStore();
    store.upsertDropboxConnection({
      sourceId: 'dropbox:default',
      displayName: 'Personal Dropbox',
      appKey: 'public-key-123',
      booksSubfolder: '',
    });

    render(h(LibraryView, {}), host);
    await new Promise((r) => setTimeout(r, 40));

    (host.querySelector('[data-testid="library-menu-btn"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 30));

    const drawer = host.querySelector('[data-testid="library-side-drawer"]');
    expect(drawer).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="drawer-open-file"]')).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="drawer-open-cloud"]')).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="drawer-zip-codepage"]')).not.toBeNull();
    const connBtn = drawer?.querySelector('[data-testid="drawer-open-connections"]') as HTMLButtonElement;
    expect(connBtn).not.toBeNull();
    expect(drawer?.querySelector('[data-testid="provider-capabilities-list"]')).toBeNull();

    // Clicking Cloud Connections opens dedicated responsive modal with capability badges
    connBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    const modal = host.querySelector('[data-testid="cloud-connections-modal"]');
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain('Books + Sync');
    expect(modal?.textContent).toContain('Sync only');
  });

  it('browses cached catalog-<sourceId>.json.gz in CloudBrowserView with download-free % and manual Refresh Catalog', async () => {
    const syncFiles = new Map<string, Uint8Array>();
    const initialCatalog: SourceCatalogFile = {
      sourceId: 'dropbox:main',
      providerType: 'dropbox',
      generatedAt: 1000,
      entries: [
        {
          id: 'id:1',
          name: 'RenamedCopy.epub',
          relativePath: 'SciFi/RenamedCopy.epub',
          size: 50000,
          mtime: 2000,
          providerHash: 'dbx-provider-hash-match',
        },
      ],
    };
    syncFiles.set(
      'catalog-dropbox_main.json.gz',
      new Uint8Array(gzipSync(new TextEncoder().encode(JSON.stringify(initialCatalog))))
    );

    const progressIndex: ProgressIndexEntry[] = [
      {
        bookId: 'bk_sw',
        contentHash: 'content-sw',
        pathSuffix: 'old/original.epub',
        fileName: 'original.epub',
        providerHashes: { dropbox: 'dbx-provider-hash-match' },
        title: 'SW vs WH40K',
        p: 48.2,
        t: 5000,
      },
    ];

    const syncProvider: SyncProvider = {
      providerType: 'dropbox',
      displayName: 'Mock Sync',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async readSyncFile(p) {
        return syncFiles.get(p) ?? null;
      },
      async writeSyncFile(p, d) {
        syncFiles.set(p, new Uint8Array(d));
      },
      async deleteSyncFile(p) {
        syncFiles.delete(p);
      },
    };

    const downloadSpy = vi.fn(async () => {
      throw new Error('Should not download during folder browse');
    });
    const listSpy = vi.fn<BookSourceProvider['listDirectory']>(async () => [
      {
        id: 'id:2',
        name: 'FreshFromCloud.fb2',
        relativePath: 'FreshFromCloud.fb2',
        isFolder: false,
        size: 12000,
        mtime: 3000,
      } satisfies CloudFileEntry,
    ]);

    const sourceProvider: BookSourceProvider = {
      sourceId: 'dropbox:main',
      providerType: 'dropbox',
      displayName: 'Main Dropbox',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      listDirectory: listSpy,
      async getFileMeta() {
        return null;
      },
      downloadFileStream: downloadSpy,
    };

    const engine = configureCloudSyncEngine({
      getSyncProvider: () => syncProvider,
      getBookSourceProvider: () => sourceProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
    });

    render(
      h(CloudBrowserView, {
        sourceProvider,
        syncEngine: engine,
        cachedBooks: [],
        progressIndex,
        busy: false,
        onBack: () => {},
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
        onCatalogRefreshed: () => {},
      }),
      host
    );

    await new Promise((r) => setTimeout(r, 50));

    // Cached catalog avoids live listDirectory calls completely on open.
    expect(listSpy).not.toHaveBeenCalled();
    expect(downloadSpy).not.toHaveBeenCalled();

    // Navigate into SciFi folder -> shows download-free % matched by providerHash!
    (host.querySelector('[data-testid="cloud-folder-SciFi"]') as HTMLElement).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(host.querySelector('[data-testid="cloud-progress-RenamedCopy.epub"]')?.textContent).toBe(
      '48.2%'
    );

    // Click manual Refresh Catalog -> triggers listDirectory and updates catalog.
    (host.querySelector('[data-testid="refresh-catalog-btn"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 50));
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(syncFiles.has('catalog-dropbox_main.json.gz')).toBe(true);
  });
});
