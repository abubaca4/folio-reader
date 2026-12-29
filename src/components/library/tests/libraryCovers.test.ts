import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import {
  getCoverThumbnail,
  getPersistedProgressIndex,
  putCoverThumbnail,
  putPersistedProgressIndex,
} from '@/storage';
import type { BookSourceProvider } from '@/storage/providers';
import {
  CloudBrowserView,
  readSavedCloudViewMode,
  resetSavedCloudViewModeForTests,
} from '@/components/library/CloudBrowserView';
import { LibraryView } from '@/components/LibraryView';
import { useLibraryHost, confirmAction } from './libraryHarness';

describe('Library and cloud cover thumbnails', () => {
  let host: HTMLDivElement;
  useLibraryHost((mountedHost) => {
    host = mountedHost;
  });

  async function verifyCloudCoverViews() {
    // 3. CloudBrowserView matches cloud entries to cached coverThumbnails across view modes
    // and distinguishes single-column List vs compact Small Icons card grid
    const cloudProvider: BookSourceProvider = {
      sourceId: 'webdav:nas-covers',
      providerType: 'webdav',
      displayName: 'Cover NAS',
      getAccountLabel: () => 'alex~nas.example',
      async isAuthenticated() {
        return true;
      },
      async authenticate() {},
      async logout() {},
      async listDirectory() {
        return [
          {
            id: 'dir1',
            name: 'SciFi',
            relativePath: 'Books/SciFi',
            isFolder: true,
            size: 0,
            mtime: 1000,
          },
          {
            id: 'b-found',
            name: 'Foundation.fb2',
            relativePath: 'Books/Foundation.fb2',
            isFolder: false,
            size: 123_456,
            mtime: 50_000,
          },
        ];
      },
      async getFileMeta() {
        return null;
      },
      async downloadFileStream() {
        throw new Error('unused');
      },
    };

    const progressIdx = await getPersistedProgressIndex();
    render(
      h(CloudBrowserView, {
        sourceProvider: cloudProvider,
        cachedBooks: [],
        progressIndex: progressIdx,
        busy: false,
        onBack: () => {},
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
      }),
      host
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-view-mode-select"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-file-Foundation.fb2"]')).not.toBeNull();
    });

    const viewSelect = host.querySelector(
      '[data-testid="cloud-view-mode-select"]'
    ) as HTMLSelectElement;

    // List mode: single-column dense list with full-filename row and cover thumbnail
    viewSelect.value = 'list';
    viewSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      const listContainer = host.querySelector('[data-testid="cloud-entries-list"]') as HTMLElement;
      expect(listContainer?.getAttribute('data-view-mode')).toBe('list');
      expect(host.querySelector('[data-testid="cloud-thumb-Foundation.fb2"]')).not.toBeNull();
    });
    const listContainer = host.querySelector('[data-testid="cloud-entries-list"]') as HTMLElement;
    expect(listContainer.classList.contains('cloud-entries-list')).toBe(true);
    expect(
      host
        .querySelector('[data-testid="cloud-file-Foundation.fb2"]')
        ?.classList.contains('cloud-entry-icon-card')
    ).toBe(false);

    // Small Icons mode: icon-above-label card grid matching Medium/Large/XLarge family
    viewSelect.value = 'small';
    viewSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      const smallCard = host.querySelector(
        '[data-testid="cloud-file-Foundation.fb2"]'
      ) as HTMLElement;
      expect(smallCard?.classList.contains('cloud-entry-icon-card')).toBe(true);
      expect(smallCard?.classList.contains('cloud-entry-small')).toBe(true);
      expect(host.querySelector('[data-testid="cloud-thumb-Foundation.fb2"]')).not.toBeNull();
    });
  }
  it('persists coverThumbnails for evicted books in LibraryView, renders matched thumbs in CloudBrowserView, separates List vs Small Icons, and applies responsive defaults', async () => {
    // 1. Responsive default: details on desktop (>=768), list on mobile (<768) when unset
    const origInnerWidth = window.innerWidth;
    resetSavedCloudViewModeForTests();
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    expect(readSavedCloudViewMode()).toBe('details');

    resetSavedCloudViewModeForTests();
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    expect(readSavedCloudViewMode()).toBe('list');
    Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
    resetSavedCloudViewModeForTests();

    // 2. Evicted book in LibraryView history still renders persisted cover thumbnail & deletes it on Remove from history
    const evictedBookId = 'bk_evicted_cover_book';
    await putPersistedProgressIndex([
      {
        bookId: evictedBookId,
        contentHash: 'hash-evicted',
        pathSuffix: 'books/foundation.fb2',
        fileName: 'Foundation.fb2',
        sourceUri: 'alex@webdav:/Books/Foundation.fb2',
        format: 'fb2',
        title: 'Foundation',
        author: 'Isaac Asimov',
        p: 42.5,
        t: 50_000,
      },
    ]);
    await putCoverThumbnail({
      bookId: evictedBookId,
      blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/webp' }),
      mimeType: 'image/webp',
      width: 120,
      height: 180,
      updatedAt: 50_000,
    });

    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    let urlCounter = 0;
    URL.createObjectURL = vi.fn(() => `blob:mock-cover-${++urlCounter}`);
    URL.revokeObjectURL = vi.fn();

    try {
      render(h(LibraryView, {}), host);
      await vi.waitFor(() => {
        expect(
          host.querySelector(`[data-testid="book-row-cloud:${evictedBookId}"] img.book-cover-img`)
        ).not.toBeNull();
      });

      const evictedThumbImg = host.querySelector(
        `[data-testid="book-row-cloud:${evictedBookId}"] img.book-cover-img`
      ) as HTMLImageElement | null;
      expect(evictedThumbImg?.src).toContain('blob:mock-cover-');

      await verifyCloudCoverViews();

      // 4. Updating a cover thumbnail revokes old objectURL and swaps image live; Remove from history deletes it
      render(h(LibraryView, {}), host);
      await vi.waitFor(() => {
        expect(
          host.querySelector(`[data-testid="book-row-cloud:${evictedBookId}"] img.book-cover-img`)
        ).not.toBeNull();
      });
      const prevThumbSrc = (
        host.querySelector(
          `[data-testid="book-row-cloud:${evictedBookId}"] img.book-cover-img`
        ) as HTMLImageElement
      ).src;
      await putCoverThumbnail({
        bookId: evictedBookId,
        blob: new Blob([new Uint8Array([9, 8, 7, 6])], { type: 'image/webp' }),
        mimeType: 'image/webp',
        width: 120,
        height: 180,
        updatedAt: 60_000,
      });
      await vi.waitFor(() => {
        expect(URL.revokeObjectURL).toHaveBeenCalledWith(prevThumbSrc);
        const nextImg = host.querySelector(
          `[data-testid="book-row-cloud:${evictedBookId}"] img.book-cover-img`
        ) as HTMLImageElement | null;
        expect(nextImg?.src).toBeTruthy();
        expect(nextImg?.src).not.toBe(prevThumbSrc);
      });

      await vi.waitFor(() => {
        expect(
          host.querySelector(`[data-testid="context-btn-cloud:${evictedBookId}"]`)
        ).not.toBeNull();
      });
      (
        host.querySelector(
          `[data-testid="context-btn-cloud:${evictedBookId}"]`
        ) as HTMLButtonElement
      ).click();
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="ctx-remove-history"]')).not.toBeNull();
      });
      (host.querySelector('[data-testid="ctx-remove-history"]') as HTMLButtonElement).click();
      await confirmAction(host);
      await vi.waitFor(async () => {
        expect(await getCoverThumbnail(evictedBookId)).toBeUndefined();
      });
    } finally {
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      resetSavedCloudViewModeForTests();
    }
  });
});
