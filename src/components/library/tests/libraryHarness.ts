import 'fake-indexeddb/auto';
import { h, render, type ComponentProps } from 'preact';
import { afterEach, beforeEach, expect, onTestFinished, vi } from 'vitest';
import {
  clearFolioDBDataForTests,
  clearPersistedSyncCache,
  clearSyncQueue,
  resetConnectionStoreForTests,
  resetFolioDBForTests,
} from '@/storage';
import type { BookSourceProvider, SyncProvider } from '@/storage/providers';
import { resetCloudSyncEngineForTests } from '@/sync';
import type { BookMetadata } from '@/types/book';
import {
  CloudBrowserView,
  resetSavedCloudViewModeForTests,
} from '@/components/library/CloudBrowserView';
import { LibraryView } from '@/components/LibraryView';

export function useLibraryHost(mountHost: (host: HTMLDivElement) => void) {
  let host: HTMLDivElement;
  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetSavedCloudViewModeForTests();
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
    resetConnectionStoreForTests();
    resetCloudSyncEngineForTests();
    await clearPersistedSyncCache();
    await clearSyncQueue();
    window.location.hash = '#/library';
    host = document.createElement('div');
    document.body.appendChild(host);
    mountHost(host);
  });

  afterEach(() => {
    render(null, host);
    host.remove();
    resetCloudSyncEngineForTests();
    resetConnectionStoreForTests();
  });
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function createMockSyncProvider(syncFiles: Map<string, Uint8Array>): SyncProvider {
  return {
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
}

export function makeBook(overrides: Partial<BookMetadata> = {}): BookMetadata {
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

export async function confirmAction(host: HTMLDivElement) {
  const confirm = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]');
    expect(button).not.toBeNull();
    return button!;
  });
  confirm.click();
}

export async function renderAndOpenLibraryDrawer(host: HTMLDivElement) {
  render(h(LibraryView, {}), host);
  const menuButton = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>('[data-testid="library-menu-btn"]');
    expect(button).not.toBeNull();
    return button!;
  });
  menuButton.click();
}

// Background catalog requests must stay offline even with a real connection store.
export function mockOfflineWebDav() {
  const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Offline'));
  onTestFinished(() => request.mockRestore());
}

export function renderCloudBrowser(
  host: HTMLDivElement,
  sourceProvider: BookSourceProvider,
  overrides?: Partial<ComponentProps<typeof CloudBrowserView>>
) {
  render(
    h(CloudBrowserView, {
      sourceProvider,
      cachedBooks: [],
      progressIndex: [],
      busy: false,
      onBack: () => {},
      onOpenCloudBook: () => {},
      onCacheOrPinCloudBook: () => {},
      ...overrides,
    }),
    host
  );
}

export async function openRemoveHistory(host: HTMLDivElement, pathHash: string) {
  host.querySelector<HTMLButtonElement>(`[data-testid="context-btn-${pathHash}"]`)!.click();
  const button = await vi.waitFor(() => {
    const action = host.querySelector<HTMLButtonElement>('[data-testid="ctx-remove-history"]');
    expect(action).not.toBeNull();
    return action!;
  });
  button.click();
}
