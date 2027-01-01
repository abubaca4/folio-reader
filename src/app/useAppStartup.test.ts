import { h, render } from 'preact';
import { useState } from 'preact/hooks';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { t } from '@/i18n';
import { getInitialAppRoute } from '@/router/hashRouter';
import { useAppRouting } from './useAppRouting';
import { useAppStartup } from './useAppStartup';

const { completeOAuth, flushIfDirty, getBookMetadata, syncNow } = vi.hoisted(() => ({
  completeOAuth: vi.fn(),
  flushIfDirty: vi.fn(),
  getBookMetadata: vi.fn(),
  syncNow: vi.fn(),
}));

vi.mock('@/storage', () => ({
  getConnectionStore: () => ({
    waitForHydration: async () => {},
    completeOAuthRedirectCallback: completeOAuth,
    applyMetadataCatalogFlags: () => {},
    getActiveSyncProvider: () => undefined,
  }),
  loadSyncedSettings: () => ({}),
  getBookMetadata,
}));

vi.mock('@/sync', () => ({
  configureCloudSyncEngine: () => ({
    startLifecycleListeners: () => () => {},
    flushIfDirty,
    syncNow,
  }),
}));

const storageKey = 'folio-reader-standalone-book-v1';
const rememberedBook = { pathHash: 'remembered-book', relativePath: 'local/book.txt' };
let host: HTMLDivElement;
let previousUrl: string;

beforeEach(() => {
  vi.clearAllMocks();
  completeOAuth.mockResolvedValue({ handled: false });
  getBookMetadata.mockResolvedValue(rememberedBook);
  window.localStorage.setItem(storageKey, rememberedBook.pathHash);
  host = document.createElement('div');
  previousUrl = window.location.href;
});

afterEach(async () => {
  await act(() => render(null, host));
  window.history.replaceState(null, '', previousUrl);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.removeItem(storageKey);
});

function setDisplayMode(mode: 'browser' | 'standalone' | 'ios') {
  const mediaQuery = window.matchMedia('(display-mode: standalone)');
  vi.spyOn(mediaQuery, 'matches', 'get').mockReturnValue(mode === 'standalone');
  vi.spyOn(window, 'matchMedia').mockReturnValue(mediaQuery);
  if (mode === 'ios') vi.stubGlobal('navigator', { ...navigator, standalone: true });
}

async function start(hash: string, mode: 'browser' | 'standalone' | 'ios') {
  window.history.replaceState(null, '', `/folio-reader/${hash}`);
  setDisplayMode(mode);
  const setRoute = vi.fn();
  const setIsReaderFullscreen = vi.fn();
  const setCloudConfigNotice = vi.fn();
  function Startup() {
    useAppStartup(t, setRoute, setIsReaderFullscreen, setCloudConfigNotice);
    return null;
  }
  await act(() => render(h(Startup, {}), host));
  return { setRoute, setIsReaderFullscreen };
}

it.each(['', '#/'])('leaves the browser library URL intact for hash %j', async (hash) => {
  const { setRoute } = await start(hash, 'browser');
  await vi.waitFor(() => expect(flushIfDirty).toHaveBeenCalledOnce());
  expect(getBookMetadata).not.toHaveBeenCalled();
  expect(setRoute).not.toHaveBeenCalled();
  expect(window.location.hash).toBe(hash);
});

it.each([
  ['', 'standalone'],
  ['#/', 'ios'],
] as const)('resumes the remembered book for hash %j in %s mode', async (hash, mode) => {
  const { setRoute, setIsReaderFullscreen } = await start(hash, mode);
  await vi.waitFor(() =>
    expect(setRoute).toHaveBeenCalledWith({
      name: 'reader',
      pathHash: rememberedBook.pathHash,
      automaticResume: true,
    })
  );
  expect(setIsReaderFullscreen).toHaveBeenCalledWith(false);
  expect(getBookMetadata).toHaveBeenCalledExactlyOnceWith(rememberedBook.pathHash);
  expect(window.location.pathname + window.location.hash).toBe(
    '/folio-reader/#/reader/remembered-book'
  );
});

it.each([
  '#/library',
  '#/settings',
  '#/reader',
  '#/reader/linked-book',
  '#/library/cache?path=Novels',
  '#/cloud/work?path=Shelf',
])('preserves the explicit standalone route %s', async (hash) => {
  const { setRoute } = await start(hash, 'standalone');
  await vi.waitFor(() => expect(flushIfDirty).toHaveBeenCalledOnce());
  expect(getBookMetadata).not.toHaveBeenCalled();
  expect(setRoute).not.toHaveBeenCalled();
  expect(window.location.hash).toBe(hash);
});

it.each(['#/settings', ''])(
  'preserves navigation to %j during standalone startup',
  async (hash) => {
    let resolveBook!: (book: typeof rememberedBook) => void;
    const book = new Promise<typeof rememberedBook>((resolve) => {
      resolveBook = resolve;
    });
    getBookMetadata.mockReturnValueOnce(book);
    const { setRoute } = await start('', 'standalone');
    await vi.waitFor(() => expect(getBookMetadata).toHaveBeenCalledOnce());
    window.history.replaceState(null, '', '#/settings');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    window.history.replaceState(null, '', `/folio-reader/${hash}`);
    await act(async () => {
      resolveBook(rememberedBook);
      await book;
    });
    expect(setRoute).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(hash);
  }
);

it.each([
  ['there is no remembered book', () => window.localStorage.removeItem(storageKey)],
  [
    'local storage is unavailable',
    () => {
      vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
        throw new Error('Storage unavailable');
      });
    },
  ],
])('keeps the library when %s', async (_label, arrangeStorage) => {
  arrangeStorage();
  const { setRoute } = await start('', 'standalone');
  await vi.waitFor(() => expect(flushIfDirty).toHaveBeenCalledOnce());
  expect(getBookMetadata).not.toHaveBeenCalled();
  expect(setRoute).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('');
});

it.each([
  ['missing', undefined],
  ['downloaded without reading', { ...rememberedBook, cachedWithoutReading: true }],
  ['staged', { ...rememberedBook, relativePath: 'staged-book/id/book.txt' }],
])('discards a remembered book when it is %s', async (_label, book) => {
  getBookMetadata.mockResolvedValueOnce(book);
  const { setRoute } = await start('', 'standalone');
  await vi.waitFor(() => expect(window.localStorage.getItem(storageKey)).toBeNull());
  expect(setRoute).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('');
});

it('keeps the library after a failed cache read', async () => {
  getBookMetadata.mockRejectedValueOnce(new Error('Cache unavailable'));
  const { setRoute } = await start('', 'standalone');
  await vi.waitFor(() => expect(getBookMetadata).toHaveBeenCalledOnce());
  expect(setRoute).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('');
  expect(window.localStorage.getItem(storageKey)).toBe(rememberedBook.pathHash);
});

it('keeps the OAuth return route when a standalone launch ends at the library', async () => {
  completeOAuth.mockImplementationOnce(async () => {
    window.history.replaceState(null, '', '/folio-reader/');
    return { handled: true };
  });
  const hashChange = vi.fn();
  window.addEventListener('hashchange', hashChange, { once: true });
  try {
    const { setRoute } = await start('#/settings', 'standalone');
    await vi.waitFor(() => expect(hashChange).toHaveBeenCalledOnce());
    expect(syncNow).toHaveBeenCalledOnce();
    expect(getBookMetadata).not.toHaveBeenCalled();
    expect(setRoute).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  } finally {
    window.removeEventListener('hashchange', hashChange);
  }
});

it.each([
  ['standalone', '#/library'],
  ['standalone', '#/settings'],
  ['standalone', '#/cloud/work?path=Shelf'],
  ['standalone', ''],
  ['browser', '#/library'],
] as const)('handles the saved book on %s navigation to %j', async (mode, hash) => {
  setDisplayMode(mode);
  window.history.replaceState(null, '', '/folio-reader/');
  const handleFullscreenChange = vi.fn();
  function Routing() {
    const [route, setRoute] = useState(getInitialAppRoute);
    useAppRouting(route, setRoute, handleFullscreenChange);
    return null;
  }
  await act(() => render(h(Routing, {}), host));
  expect(window.localStorage.getItem(storageKey)).toBe(rememberedBook.pathHash);
  window.history.replaceState(null, '', `/folio-reader/${hash}`);
  await act(() => {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  expect(window.localStorage.getItem(storageKey)).toBe(
    mode === 'standalone' ? null : rememberedBook.pathHash
  );
});
