import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { t } from '@/i18n';
import { useAppStartup } from './useAppStartup';

const { completeOAuth, flushIfDirty, listBooks, syncNow } = vi.hoisted(() => ({
  completeOAuth: vi.fn(),
  flushIfDirty: vi.fn(),
  listBooks: vi.fn(),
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
  listBooks,
}));

vi.mock('@/sync', () => ({
  configureCloudSyncEngine: () => ({
    startLifecycleListeners: () => () => {},
    flushIfDirty,
    syncNow,
  }),
}));

const cachedBooks = [
  { pathHash: 'unread-download', cachedWithoutReading: true },
  { pathHash: 'last-opened' },
];
let host: HTMLDivElement;
let previousUrl: string;

beforeEach(() => {
  vi.clearAllMocks();
  completeOAuth.mockResolvedValue({ handled: false });
  listBooks.mockResolvedValue(cachedBooks);
  host = document.createElement('div');
  previousUrl = window.location.href;
});

afterEach(async () => {
  await act(() => render(null, host));
  window.history.replaceState(null, '', previousUrl);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function start(hash: string, mode: 'browser' | 'standalone' | 'ios') {
  window.history.replaceState(null, '', `/folio-reader/${hash}`);
  const mediaQuery = window.matchMedia('(display-mode: standalone)');
  vi.spyOn(mediaQuery, 'matches', 'get').mockReturnValue(mode === 'standalone');
  vi.spyOn(window, 'matchMedia').mockReturnValue(mediaQuery);
  if (mode === 'ios') vi.stubGlobal('navigator', { ...navigator, standalone: true });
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
  expect(listBooks).not.toHaveBeenCalled();
  expect(setRoute).not.toHaveBeenCalled();
  expect(window.location.hash).toBe(hash);
});

it.each([
  ['', 'standalone'],
  ['#/', 'ios'],
] as const)('resumes the last eligible book for hash %j in %s mode', async (hash, mode) => {
  const { setRoute, setIsReaderFullscreen } = await start(hash, mode);
  await vi.waitFor(() =>
    expect(setRoute).toHaveBeenCalledWith({
      name: 'reader',
      pathHash: 'last-opened',
      automaticResume: true,
    })
  );
  expect(setIsReaderFullscreen).toHaveBeenCalledWith(false);
  expect(window.location.pathname + window.location.hash).toBe(
    '/folio-reader/#/reader/last-opened'
  );
});

it.each([
  '#/library',
  '#/settings',
  '#/reader/linked-book',
  '#/library/cache?path=Novels',
  '#/cloud/work?path=Shelf',
])('preserves the explicit standalone route %s', async (hash) => {
  const { setRoute } = await start(hash, 'standalone');
  await vi.waitFor(() => expect(flushIfDirty).toHaveBeenCalledOnce());
  expect(listBooks).not.toHaveBeenCalled();
  expect(setRoute).not.toHaveBeenCalled();
  expect(window.location.hash).toBe(hash);
});

it('preserves navigation while standalone startup reads the cache', async () => {
  let resolveBooks!: (books: typeof cachedBooks) => void;
  const books = new Promise<typeof cachedBooks>((resolve) => {
    resolveBooks = resolve;
  });
  listBooks.mockReturnValueOnce(books);
  const { setRoute } = await start('', 'standalone');
  await vi.waitFor(() => expect(listBooks).toHaveBeenCalledOnce());
  window.history.replaceState(null, '', '#/settings');
  await act(async () => {
    resolveBooks(cachedBooks);
    await books;
  });
  expect(setRoute).not.toHaveBeenCalled();
  expect(window.location.hash).toBe('#/settings');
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
    expect(listBooks).not.toHaveBeenCalled();
    expect(setRoute).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  } finally {
    window.removeEventListener('hashchange', hashChange);
  }
});
