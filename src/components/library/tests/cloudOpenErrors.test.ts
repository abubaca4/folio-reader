import 'fake-indexeddb/auto';
import { h, render } from 'preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryView } from '@/components/LibraryView';
import { getLanguagePreference, setLanguagePreference } from '@/i18n';
import { BookParseError } from '@/parsers/import/bookParseError';
import { UnsupportedFormatError } from '@/parsers/import/unsupportedFormatError';
import {
  clearFolioDBDataForTests,
  getConnectionStore,
  resetConnectionStoreForTests,
} from '@/storage';
import { CloudStorageError } from '@/storage/errors';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import * as cloudLoader from '@/sync/cloudBookLoader';
import { DownloadInterruptedError } from '@/sync/resumableDownload';

const sourceId = 'webdav:open-errors';
const fileName = 'Novel.azw1';
const entry: CloudFileEntry = {
  id: fileName,
  name: fileName,
  relativePath: fileName,
  isFolder: false,
  size: 100,
  mtime: 500,
};
const originalLanguage = getLanguagePreference();
const originalHash = window.location.hash;
let host: HTMLDivElement;

beforeEach(async () => {
  await clearFolioDBDataForTests();
  window.location.hash = '#/library';
  host = document.body.appendChild(document.createElement('div'));
});

afterEach(async () => {
  render(null, host);
  host.remove();
  vi.restoreAllMocks();
  resetConnectionStoreForTests();
  await setLanguagePreference(originalLanguage);
  window.location.hash = originalHash;
});

async function showCloudListing() {
  const store = getConnectionStore();
  store.upsertWebDavConnection({
    sourceId,
    displayName: 'Open errors',
    baseUrl: 'https://nas.example/dav',
    booksRootPath: '',
  });
  const provider: BookSourceProvider = {
    sourceId,
    providerType: 'webdav',
    displayName: 'Open errors',
    isAuthenticated: async () => true,
    authenticate: async () => {},
    logout: async () => {},
    getFileMeta: async () => entry,
    listDirectory: async () => [entry],
    downloadFileStream: vi.fn(),
    getAccountLabel: () => 'nas.example',
  };
  vi.spyOn(store, 'getBookSourceProvider').mockReturnValue(provider);
  vi.spyOn(store, 'getBookSourceProviders').mockReturnValue([provider]);
  render(h(LibraryView, {}), host);
  host.querySelector<HTMLButtonElement>(`[data-testid="quick-source-${sourceId}"]`)!.click();
  return vi.waitFor(() => {
    const file = host.querySelector<HTMLElement>(`[data-testid="cloud-file-${fileName}"]`);
    expect(file).not.toBeNull();
    return file!;
  });
}

function expectOpenError(message?: string) {
  expect(host.querySelector('[data-testid="parse-error"]')?.textContent).toBe(message);
  expect(host.querySelector('[data-testid="parse-progress"]')).toBeNull();
  expect(window.location.hash).toContain('#/cloud/');
}

it.each([
  ['en', 'Kindle Topaz (AZW1 / TPZ) is not yet supported.'],
  ['ru', 'Формат Kindle Topaz (AZW1 / TPZ) пока не поддерживается.'],
] as const)('shows direct and wrapped unsupported cloud formats in %s', async (locale, message) => {
  await setLanguagePreference(locale);
  const file = await showCloudListing();
  const error = new UnsupportedFormatError('Kindle Topaz (AZW1 / TPZ)');
  const load = vi
    .spyOn(cloudLoader, 'openOrCacheCloudBook')
    .mockRejectedValueOnce(error)
    .mockRejectedValueOnce(new BookParseError(fileName, error));
  const log = vi.spyOn(console, 'error');
  for (const attempt of [1, 2]) {
    file.click();
    await vi.waitFor(() => {
      expect(load).toHaveBeenCalledTimes(attempt);
      expectOpenError(message);
    });
  }
  expect(log).not.toHaveBeenCalled();
});

it.each([
  {
    error: new BookParseError(fileName, 'Malformed edition'),
    message:
      'Could not read “Novel.azw1”. Check the file or try another copy. Your reading history has not been removed.',
  },
  {
    error: new CloudStorageError({ code: 'AUTH_EXPIRED', providerType: 'webdav' }),
    message: 'WebDAV session expired. Please reconnect in Cloud Connections.',
  },
  {
    error: new DownloadInterruptedError({
      providerType: 'webdav',
      downloadedBytes: 64,
      totalSize: 128,
    }),
    message: 'Download interrupted at 50% (64 B / 128 B). Tap again when online to resume.',
  },
  { error: new DOMException('Cancelled', 'AbortError'), message: undefined },
])('preserves the cloud open fallback for $error', async ({ error, message }) => {
  await setLanguagePreference('en');
  const file = await showCloudListing();
  const load = vi.spyOn(cloudLoader, 'openOrCacheCloudBook').mockRejectedValue(error);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  file.click();
  await vi.waitFor(() => {
    expect(load).toHaveBeenCalledOnce();
    expectOpenError(message);
  });
  if (message === undefined) expect(log).not.toHaveBeenCalled();
});
