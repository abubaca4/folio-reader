import { h, render } from 'preact';
import { describe, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { createMemoryKV } from '@/storage/tests/memoryKeyValue';
import {
  ConnectionStore,
  getBookMetadata,
  getBookState,
  getCachedDirectoryListing,
  putBookMetadata,
  putBookState,
  putCachedDirectoryListing,
  setConnectionStoreForTests,
} from '@/storage';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { getLocalMetadataCatalog, saveLocalMetadataCatalog } from '@/sync';
import { computePathHash } from '@/utils/pathHash';
import type { BookMetadata } from '@/types/book';
import { CloudBrowserView } from '@/components/library/CloudBrowserView';
import {
  useLibraryHost,
  makeBook,
  confirmAction,
  mockOfflineWebDav,
  renderCloudBrowser,
} from './libraryHarness';

describe('Cloud browser write actions', () => {
  let host: HTMLDivElement;
  useLibraryHost((mountedHost) => {
    host = mountedHost;
  });

  async function seedWritableDirectory() {
    // Pre-populate nested folder cache & catalog entries under OldFolder to verify eviction & updates
    await putCachedDirectoryListing('webdav:rw', 'OldFolder', [
      {
        id: 'nf',
        name: 'Child.fb2',
        relativePath: 'OldFolder/Child.fb2',
        isFolder: false,
        size: 50,
        mtime: 500,
      },
    ]);
    await putCachedDirectoryListing('webdav:rw', 'OldFolder/Sub', [
      {
        id: 'nf2',
        name: 'Deep.fb2',
        relativePath: 'OldFolder/Sub/Deep.fb2',
        isFolder: false,
        size: 60,
        mtime: 500,
      },
    ]);
    await saveLocalMetadataCatalog('webdav:rw', {
      schemaVersion: 1,
      updatedAt: 1000,
      entries: [
        {
          path: 'OldFolder/Child.fb2',
          size: 50,
          lastModified: 500,
          format: 'fb2',
          title: 'Child',
          authors: ['A'],
          indexedAt: 1000,
        },
        {
          path: 'Book.epub',
          size: 512,
          lastModified: 1000,
          format: 'epub',
          title: 'Book',
          authors: ['B'],
          indexedAt: 1000,
        },
      ],
    });
  }

  async function mountWritableDirectory() {
    mockOfflineWebDav();
    const store = new ConnectionStore({ storage: createMemoryKV() });
    store.upsertWebDavConnection({
      sourceId: 'webdav:rw',
      displayName: 'Writable NAS',
      baseUrl: 'http://localhost:8092/dav',
      booksRootPath: '',
      metadataCatalogEnabled: true,
    });
    setConnectionStoreForTests(store);

    let rootEntries: CloudFileEntry[] = [
      {
        id: 'f1',
        name: 'OldFolder',
        relativePath: 'OldFolder',
        isFolder: true,
        size: 0,
        mtime: 1000,
      },
      {
        id: 'b1',
        name: 'Book.epub',
        relativePath: 'Book.epub',
        isFolder: false,
        size: 512,
        mtime: 1000,
      },
    ];

    await seedWritableDirectory();
    const rwProvider: BookSourceProvider = {
      sourceId: 'webdav:rw',
      providerType: 'webdav',
      displayName: 'Writable NAS',
      canWrite: true,
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [...rootEntries],
      getFileMeta: async () => null,
      downloadFileStream: async () => new ReadableStream(),
      createFolder: async (_parent, folderName) => {
        rootEntries = [
          ...rootEntries,
          {
            id: folderName,
            name: folderName,
            relativePath: folderName,
            isFolder: true,
            size: 0,
            mtime: 2000,
          },
        ];
      },
      uploadFile: async (_parent, file, onProgress) => {
        onProgress?.(file.size, file.size);
        rootEntries = [
          ...rootEntries,
          {
            id: file.name,
            name: file.name,
            relativePath: file.name,
            isFolder: false,
            size: file.size,
            mtime: 3000,
          },
        ];
      },
      renameEntry: async (entryPath, newName, isFolder) => {
        rootEntries = rootEntries.map((item) =>
          item.relativePath === entryPath
            ? { ...item, name: newName, relativePath: newName, isFolder }
            : item
        );
      },
      deleteEntry: async (entryPath) => {
        rootEntries = rootEntries.filter((item) => item.relativePath !== entryPath);
      },
    };
    renderCloudBrowser(host, rwProvider);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-new-folder-btn"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="cloud-folder-OldFolder"]')).not.toBeNull();
    });
    return rwProvider;
  }

  it('creates folders and uploads book files', async () => {
    await mountWritableDirectory();
    // Opening file actions must not insert their labels into the filename's layout.
    const fileRow = host.querySelector('[data-testid="cloud-file-Book.epub"]')!;
    const actionsButton = fileRow.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    actionsButton.click();
    await vi.waitFor(() => {
      const dialog = host.querySelector('[data-testid="cloud-entry-menu-Book.epub"]');
      expect(dialog?.getAttribute('role')).toBe('dialog');
      expect(fileRow.contains(dialog)).toBe(false);
      expect(dialog?.querySelector('[data-testid="cloud-menu-rename-Book.epub"]')).not.toBeNull();
      expect(dialog?.querySelector('[data-testid="cloud-menu-delete-Book.epub"]')).not.toBeNull();
    });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await vi.waitFor(() => expect(actionsButton.getAttribute('aria-expanded')).toBe('false'));

    // 1. Create folder validation rejects ".." / "/" and creates valid folder
    (host.querySelector('[data-testid="cloud-new-folder-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-new-folder-input"]')).not.toBeNull();
    });
    const nfInput = host.querySelector(
      '[data-testid="cloud-new-folder-input"]'
    ) as HTMLInputElement;
    nfInput.value = 'Bad/Folder';
    nfInput.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    (host.querySelector('[data-testid="cloud-new-folder-submit"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(
        host.querySelector('[data-testid="cloud-new-folder-modal"] .error-banner')?.textContent
      ).toContain('/');
    });

    nfInput.value = 'AddedDir';
    nfInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-new-folder-modal"] .error-banner')).toBeNull();
    });
    (host.querySelector('[data-testid="cloud-new-folder-submit"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-folder-AddedDir"]')).not.toBeNull();
    });

    // 1b. Upload file via hidden multi-file picker. The accept list must
    // stay restricted to book extensions: without it Android Firefox
    // receives a */* picker intent and prompts for media permissions.
    const uploadInput = host.querySelector(
      '[data-testid="cloud-upload-file-input"]'
    ) as HTMLInputElement;
    expect(uploadInput.accept).toBe(
      '.fb2,.fb3,.epub,.txt,.md,.markdown,.docx,.doc,.rtf,.pdf,.djvu,.djv,.zip,.fb2.zip'
    );
    const uploadFile = new File([new Uint8Array([1, 2, 3])], 'Uploaded.fb2', { type: 'text/xml' });
    Object.defineProperty(uploadInput, 'files', { value: [uploadFile], configurable: true });
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-file-Uploaded.fb2"]')).not.toBeNull();
    });
  });

  it('renames and deletes folders and updates the listing and catalog', async () => {
    await mountWritableDirectory();
    // 2. Rename OldFolder -> RenamedFolder via context menu, evicting descendant caches & rewriting catalog path
    (
      host.querySelector('[data-testid="cloud-entry-menu-btn-OldFolder"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-menu-rename-OldFolder"]')).not.toBeNull();
    });
    (
      host.querySelector('[data-testid="cloud-menu-rename-OldFolder"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-rename-input"]')).not.toBeNull();
    });
    const renameInput = host.querySelector(
      '[data-testid="cloud-rename-input"]'
    ) as HTMLInputElement;
    renameInput.value = 'RenamedFolder';
    renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    (host.querySelector('[data-testid="cloud-rename-submit"]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      expect(host.querySelector('[data-testid="cloud-folder-RenamedFolder"]')).not.toBeNull();
      expect(await getCachedDirectoryListing('webdav:rw', 'OldFolder')).toBeNull();
      expect(await getCachedDirectoryListing('webdav:rw', 'OldFolder/Sub')).toBeNull();
      const renamedCat = await getLocalMetadataCatalog('webdav:rw');
      expect(renamedCat?.entries.some((e) => e.path === 'RenamedFolder/Child.fb2')).toBe(true);
    });

    // 3. Delete RenamedFolder with folder warning confirmation -> prunes catalog entries cleanly
    (
      host.querySelector('[data-testid="cloud-entry-menu-btn-RenamedFolder"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="cloud-menu-delete-RenamedFolder"]')).not.toBeNull();
    });
    (
      host.querySelector('[data-testid="cloud-menu-delete-RenamedFolder"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      const delDialog = host.querySelector('[data-testid="confirm-dialog"]');
      expect(delDialog).not.toBeNull();
      expect(delDialog?.textContent).toContain('RenamedFolder');
      expect(delDialog?.textContent).toContain('contents');
    });
    (host.querySelector('[data-testid="confirm-dialog-confirm"]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      expect(host.querySelector('[data-testid="cloud-folder-RenamedFolder"]')).toBeNull();
      const afterDelCat = await getLocalMetadataCatalog('webdav:rw');
      expect(afterDelCat?.entries.map((e) => e.path)).toEqual(['Book.epub']);
    });
  });

  it('shows previous and incoming sizes for each replacement in an upload batch', async () => {
    const provider = await mountWritableDirectory();
    const getFileMeta = vi
      .spyOn(provider, 'getFileMeta')
      .mockImplementation(async (path) =>
        path === 'Book.epub'
          ? { id: path, name: path, relativePath: path, isFolder: false, size: 0, mtime: 1000 }
          : null
      );
    const uploadFile = vi.spyOn(provider, 'uploadFile');
    const uploadInput = host.querySelector<HTMLInputElement>(
      '[data-testid="cloud-upload-file-input"]'
    )!;
    const files = [
      new File([new Uint8Array(1024)], 'Book.epub'),
      new File([new Uint8Array(2048)], 'Book.epub'),
      new File([], 'Book.epub'),
      new File([], 'New.epub'),
      new File(['abc'], 'New.epub'),
    ];
    Object.defineProperty(uploadInput, 'files', { value: files, configurable: true });
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      const rows = host.querySelectorAll('.cloud-upload-conflicts li');
      expect(Array.from(rows, (row) => row.textContent)).toEqual([
        'Book.epub (0 B → 1.0 KB)',
        'Book.epub (1.0 KB → 2.0 KB)',
        'Book.epub (2.0 KB → 0 B)',
        'New.epub (0 B → 3 B)',
      ]);
    });
    expect(getFileMeta.mock.calls).toEqual([['Book.epub'], ['New.epub']]);
    expect(uploadFile).not.toHaveBeenCalled();
    host.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('[data-testid="confirm-dialog"]')).toBeNull());
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('CloudBrowserView displays "Updated" badge when remote eTag/size/mtime changed and refreshes cached book on upload overwrite', async () => {
    const sampleV1 = `<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info><author><first-name>A</first-name><last-name>B</last-name></author><book-title>Serial</book-title></title-info></description><body><section><title><p>Ch1</p></title><p>${'X'.repeat(800)}</p></section></body></FictionBook>`;
    const sampleV2 = `<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info><author><first-name>A</first-name><last-name>B</last-name></author><book-title>Serial</book-title></title-info></description><body><section><title><p>Ch1</p></title><p>${'X'.repeat(800)}</p></section><section><title><p>Ch2</p></title><p>${'Y'.repeat(800)}</p></section></body></FictionBook>`;
    const v2Bytes = new TextEncoder().encode(sampleV2);
    setPlatformFileStore(createMemoryFileStore());
    const v1Hash = await computePathHash('cloud/webdav:upd/Serial.fb2');

    await putBookMetadata(
      makeBook({
        pathHash: v1Hash,
        relativePath: 'cloud/webdav:upd/Serial.fb2',
        fileName: 'Serial.fb2',
        title: 'Serial',
        sourceId: 'webdav:upd',
        opfsKey: `raw_${v1Hash}_Serial.fb2`,
        fileSize: sampleV1.length,
        totalChars: 800,
        chapterCount: 1,
        chapterWeights: [800],
        chapterIds: ['ch0'],
        remoteEtag: 'etag-old',
        remoteSize: sampleV1.length,
        remoteMtime: 1000,
      })
    );
    await putBookState({
      pathHash: v1Hash,
      updatedAt: 5000,
      percent: 50,
      anchor: {
        chapterId: 'ch0',
        chapterIndex: 0,
        blockIndex: 1,
        charOffset: 400,
        contextBefore: 'XX',
        contextAfter: 'XX',
        globalPercent: 50,
        updatedAt: 5000,
      },
    });

    let remoteMeta: CloudFileEntry = {
      id: 'Serial.fb2',
      name: 'Serial.fb2',
      relativePath: 'Serial.fb2',
      isFolder: false,
      size: v2Bytes.byteLength - 1,
      mtime: 9000,
      eTag: 'etag-external-new',
    };
    const provider: BookSourceProvider = {
      sourceId: 'webdav:upd',
      providerType: 'webdav',
      displayName: 'Update NAS',
      canWrite: true,
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [remoteMeta],
      getFileMeta: async () => remoteMeta,
      downloadFileStream: async () => new ReadableStream(),
      uploadFile: async (_parent, file) => {
        remoteMeta = {
          ...remoteMeta,
          size: file.size,
          mtime: 12_000,
          eTag: 'etag-uploaded-v2',
        };
      },
    };

    const cachedBooks = [await getBookMetadata(v1Hash)].filter(Boolean) as BookMetadata[];
    let libRefreshes = 0;
    render(
      h(CloudBrowserView, {
        sourceProvider: provider,
        cachedBooks,
        progressIndex: [],
        busy: false,
        onBack: () => {},
        onLibraryRefresh: () => {
          libRefreshes += 1;
        },
        onOpenCloudBook: () => {},
        onCacheOrPinCloudBook: () => {},
      }),
      host
    );
    await vi.waitFor(() => {
      // Shows "Updated" badge while cached book has older eTag
      const updatedBadge = host.querySelector('[data-testid="cloud-updated-Serial.fb2"]');
      expect(updatedBadge).not.toBeNull();
      expect(updatedBadge?.textContent).toBe('Updated');
    });

    // Overwrite via uploadFile -> immediately refreshes cached book & recalculates % and fileSize
    const uploadInput = host.querySelector(
      '[data-testid="cloud-upload-file-input"]'
    ) as HTMLInputElement;
    const v2File = new File([v2Bytes], 'Serial.fb2', { type: 'text/xml', lastModified: 12_000 });
    Object.defineProperty(uploadInput, 'files', { value: [v2File], configurable: true });
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(host.querySelector('.cloud-upload-conflicts li')?.textContent).toBe(
        `Serial.fb2 (${v2Bytes.byteLength - 1} B → ${v2Bytes.byteLength} B)`
      );
    });
    host.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!.click();
    expect((await getBookMetadata(v1Hash))?.remoteEtag).not.toBe('etag-uploaded-v2');
    Object.defineProperty(uploadInput, 'files', { value: [v2File], configurable: true });
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }));
    await confirmAction(host);
    await vi.waitFor(async () => {
      expect(libRefreshes).toBeGreaterThanOrEqual(1);
      const refreshedMeta = await getBookMetadata(v1Hash);
      expect(refreshedMeta?.remoteEtag).toBe('etag-uploaded-v2');
      expect(refreshedMeta?.fileSize).toBe(v2Bytes.byteLength);
      expect(refreshedMeta?.chapterCount).toBe(2);
      const refreshedState = await getBookState(v1Hash);
      expect(refreshedState?.percent).toBeLessThan(35);
      expect(refreshedState?.percent).toBeGreaterThan(15);
    });
  });
});
