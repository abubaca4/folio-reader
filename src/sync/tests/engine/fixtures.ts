import type { SyncProvider } from '@/storage/providers';
import type { BookMetadata } from '@/types/book';
import {
  clearFolioDBDataForTests,
  clearSyncQueue,
  CloudStorageError,
  resetFolioDBForTests,
  resetSettingsMemoryFallbackForTests,
} from '@/storage';

export function createMemorySyncProvider(authenticated = true): SyncProvider & {
  files: Map<string, Uint8Array>;
  failNetwork: boolean;
} {
  const files = new Map<string, Uint8Array>();
  return {
    providerType: 'dropbox',
    displayName: 'Mock Dropbox Sync',
    files,
    failNetwork: false,
    async isAuthenticated() {
      return authenticated;
    },
    async authenticate() {},
    async logout() {},
    async readSyncFile(relativePath) {
      if (this.failNetwork) throw new TypeError('Failed to fetch');
      const val = files.get(relativePath);
      return val ? new Uint8Array(val) : null;
    },
    async writeSyncFile(relativePath, data) {
      if (this.failNetwork) throw new TypeError('Failed to fetch');
      files.set(relativePath, new Uint8Array(data));
    },
    async deleteSyncFile(relativePath) {
      if (this.failNetwork) throw new TypeError('Failed to fetch');
      files.delete(relativePath);
    },
  };
}

export function withCreateOnlyHistory(provider = createMemorySyncProvider()) {
  provider.readVersionedSyncFile = async (path) => ({
    data: await provider.readSyncFile(path),
    version: provider.files.has(path) ? 'existing' : null,
  });
  provider.writeVersionedSyncFile = async (path, data, expected) => {
    if (expected !== null || provider.files.has(path))
      throw new CloudStorageError({ code: 'CONFLICT', providerType: provider.providerType });
    provider.files.set(path, data);
  };
  return provider;
}

export function makeBook(overrides: Partial<BookMetadata> = {}): BookMetadata {
  return {
    pathHash: 'hash-book-1',
    relativePath: 'BOOKS/Dune.epub',
    fileName: 'Dune.epub',
    format: 'epub',
    title: 'Dune',
    authors: ['Frank Herbert'],
    genres: ['sci-fi'],
    chapterCount: 5,
    totalChars: 20_000,
    fileSize: 4096,
    parserVersion: 1,
    isPinned: true,
    lastOpenedAt: 5000,
    addedAt: 1000,
    opfsKey: 'raw_book_1',
    sourceId: 'dropbox:default',
    sourceUri: 'alex@dropbox:/BOOKS/Dune.epub',
    providerHash: 'dbx-provider-hash-1',
    remoteEtag: 'rev-1',
    remoteSize: 4096,
    remoteMtime: 5000,
    toc: [],
    ...overrides,
  };
}

export async function resetSyncEngineTestData() {
  resetFolioDBForTests();
  resetSettingsMemoryFallbackForTests();
  await clearFolioDBDataForTests();
  await clearSyncQueue();
}
