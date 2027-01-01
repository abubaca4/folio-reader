import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App, resolveTopbarSwipeTab } from '@/App';
import { LibraryView } from '@/components/LibraryView';
import { SettingsView } from '@/components/SettingsView';
import { getPlatform } from '@/platform';
import { ConnectionStore, setConnectionStoreForTests } from '@/storage/connectionStore';
import type { BookSourceProvider } from '@/storage/providers';
import {
  getBookMetadata,
  getBookState,
  getConnectionStore,
  listCustomAssets,
  loadReaderSettings,
  putBookMetadata,
  putBookState,
  putChaptersBatch,
  putCustomAsset,
  saveReaderSettings,
} from '@/storage';
import {
  makeMeta,
  clickSettings,
  openSettingsGroup,
  waitForReaderLoaded,
  resetReaderTestState,
} from './readerFixtures';

async function setLaunchUrl(url: string) {
  // Happy DOM queues hashchange for replaceState. Let it settle before mounting.
  const hash = new URL(url, window.location.href).hash;
  const changed =
    hash !== window.location.hash
      ? new Promise((resolve) => window.addEventListener('hashchange', resolve, { once: true }))
      : undefined;
  window.history.replaceState(null, '', url);
  await changed;
}

describe('app navigation', () => {
  beforeEach(resetReaderTestState);

  it('renders bottom bar theme and language icon switchers with accessibility labels and cycles modes cleanly', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      render(h(App, { needRefresh: false }), host);
      await new Promise((r) => setTimeout(r, 30));

      expect(host.querySelector('.topbar')).toBeNull();
      expect(host.querySelector('[data-testid="app-bottom-bar"]')).not.toBeNull();
      const themeBtn = host.querySelector('[data-testid="topbar-theme-btn"]') as HTMLButtonElement;
      const langBtn = host.querySelector('[data-testid="topbar-lang-btn"]') as HTMLButtonElement;
      expect(themeBtn).not.toBeNull();
      expect(langBtn).not.toBeNull();
      expect(themeBtn.querySelector('svg')).not.toBeNull();
      expect(langBtn.querySelector('svg')).not.toBeNull();
      expect(themeBtn.getAttribute('aria-label')).toBeTruthy();
      expect(themeBtn.getAttribute('title')).toBeTruthy();
      expect(langBtn.getAttribute('aria-label')).toBeTruthy();
      expect(langBtn.getAttribute('title')).toBeTruthy();
      expect(themeBtn.querySelector('.bottom-bar-label')?.textContent).toBe('Auto');
      expect(langBtn.querySelector('.bottom-bar-label')?.textContent).toBe('Auto');

      themeBtn.click();
      langBtn.click();
      await new Promise((r) => setTimeout(r, 20));

      expect(loadReaderSettings().themeMode).toBe('light');
      expect(themeBtn.querySelector('.bottom-bar-label')?.textContent).toBe('Light');
      expect(langBtn.querySelector('.bottom-bar-label')?.textContent).toBe('EN');

      // Reset language preference back to English/auto cleanly so subsequent runs stay default
      langBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      langBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      expect(langBtn.querySelector('.bottom-bar-label')?.textContent).toBe('Auto');
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it('switches tabs on horizontal topbar swipes and ignores vertical/diagonal swipes', async () => {
    expect(resolveTopbarSwipeTab('library', -60, 5)).toBe('reader');
    expect(resolveTopbarSwipeTab('reader', -60, 5)).toBe('settings');
    expect(resolveTopbarSwipeTab('settings', 60, 5)).toBe('reader');
    expect(resolveTopbarSwipeTab('reader', 60, 5)).toBe('library');
    expect(resolveTopbarSwipeTab('library', -40, 0)).toBeNull();
    expect(resolveTopbarSwipeTab('library', -60, 50)).toBeNull();

    const origHash = window.location.hash;
    window.location.hash = '#/library';

    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      render(h(App, { needRefresh: false }), host);
      await new Promise((r) => setTimeout(r, 30));

      const bottomNav = host.querySelector('[data-testid="app-bottom-bar"]') as HTMLElement;
      const fireSwipe = (el: HTMLElement, x1: number, y1: number, x2: number, y2: number) => {
        const ts = new Event('touchstart', { bubbles: true }) as Event & {
          touches: Array<{ clientX: number; clientY: number }>;
        };
        Object.defineProperty(ts, 'touches', { value: [{ clientX: x1, clientY: y1 }] });
        el.dispatchEvent(ts);
        const te = new Event('touchend', { bubbles: true }) as Event & {
          changedTouches: Array<{ clientX: number; clientY: number }>;
        };
        Object.defineProperty(te, 'changedTouches', { value: [{ clientX: x2, clientY: y2 }] });
        el.dispatchEvent(te);
      };

      // Horizontal swipe left on app bottom bar: Library -> Reader (app-bottom-bar unmounts inside Reader view)
      fireSwipe(bottomNav, 260, 20, 180, 25);
      await new Promise((r) => setTimeout(r, 20));
      expect(window.location.hash).toBe('#/reader');
      expect(host.querySelector('[data-testid="app-bottom-bar"]')).toBeNull();

      // Navigate to Settings where app-bottom-bar is rendered
      window.location.hash = '#/settings';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await new Promise((r) => setTimeout(r, 20));
      const settingsBottomNav = host.querySelector('[data-testid="app-bottom-bar"]') as HTMLElement;
      expect(settingsBottomNav).not.toBeNull();

      // Diagonal swipe is ignored
      fireSwipe(settingsBottomNav, 100, 20, 160, 90);
      await new Promise((r) => setTimeout(r, 20));
      expect(window.location.hash).toBe('#/settings');

      // Horizontal swipe right on app bottom bar: Settings -> Reader
      fireSwipe(settingsBottomNav, 100, 20, 180, 24);
      await new Promise((r) => setTimeout(r, 20));
      expect(window.location.hash).toBe('#/reader');
    } finally {
      render(null, host);
      host.remove();
      window.location.hash = origHash;
    }
  });

  it('opens a dropdown popover on topbar language button when more than 2 locales are registered', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const threeLocales = [
      { code: 'en', nativeName: 'English', shortCode: 'EN' },
      { code: 'ru', nativeName: 'Русский', shortCode: 'RU' },
      { code: 'de', nativeName: 'Deutsch', shortCode: 'DE' },
    ];
    try {
      render(h(App, { needRefresh: false, availableLocales: threeLocales }), host);
      await new Promise((r) => setTimeout(r, 25));

      const langBtn = host.querySelector('[data-testid="topbar-lang-btn"]') as HTMLButtonElement;
      expect(langBtn.getAttribute('aria-haspopup')).toBe('menu');
      expect(host.querySelector('[data-testid="topbar-lang-menu"]')).toBeNull();

      // Clicking opens the popover listing Auto + all 3 locales
      langBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      const menu = host.querySelector('[data-testid="topbar-lang-menu"]') as HTMLElement;
      expect(menu).not.toBeNull();
      expect(menu.querySelector('[data-testid="topbar-lang-option-auto"]')).not.toBeNull();
      expect(menu.querySelector('[data-testid="topbar-lang-option-en"]')?.textContent).toBe(
        'English'
      );
      expect(menu.querySelector('[data-testid="topbar-lang-option-ru"]')?.textContent).toBe(
        'Русский'
      );
      expect(menu.querySelector('[data-testid="topbar-lang-option-de"]')?.textContent).toBe(
        'Deutsch'
      );

      // Selecting an option updates label and closes menu; reset cleanly afterwards
      (menu.querySelector('[data-testid="topbar-lang-option-ru"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 15));
      expect(host.querySelector('[data-testid="topbar-lang-menu"]')).toBeNull();
      expect(langBtn.querySelector('.bottom-bar-label')?.textContent).toBe('RU');

      langBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      (host.querySelector('[data-testid="topbar-lang-option-auto"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      render(null, host);
      host.remove();
    }
  });

  it('replaces Menu with Library in nested cloud folders and restores it on exit', async () => {
    const originalUrl = window.location.href;
    const previousStore = getConnectionStore();
    const entries = new Map<string, string>();
    const store = new ConnectionStore({
      storage: {
        getItem: (key) => entries.get(key) ?? null,
        setItem: (key, value) => {
          entries.set(key, value);
        },
        removeItem: (key) => {
          entries.delete(key);
        },
      },
    });
    const sourceId = 'webdav:cloud-exit';
    store.upsertWebDavConnection({ sourceId, baseUrl: 'https://dav.test/dav' });
    const rootEntries = [
      { id: 'author', name: 'Author', relativePath: 'Author', isFolder: true, size: 0, mtime: 100 },
    ];
    let finishNested!: (entries: typeof rootEntries) => void;
    const pendingNested = new Promise<typeof rootEntries>((resolve) => {
      finishNested = resolve;
    });
    const listDirectory = vi.fn(async (path: string) =>
      path === '' ? rootEntries : pendingNested
    );
    const provider: BookSourceProvider = {
      sourceId,
      providerType: 'webdav',
      displayName: 'Test WebDAV',
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory,
      getFileMeta: async () => null,
      downloadFileStream: async () => new ReadableStream(),
    };
    vi.spyOn(store, 'getBookSourceProvider').mockReturnValue(provider);
    setConnectionStoreForTests(store);
    const nestedHash = '#/cloud/webdav%3Acloud-exit?path=Author%2FSeries%2FVolume';
    const host = document.createElement('div');
    document.body.appendChild(host);
    const find = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);

    try {
      window.history.replaceState(null, '', nestedHash);
      render(h(App, { needRefresh: false }), host);
      await vi.waitFor(() => {
        expect(find('cloud-browser-view')).not.toBeNull();
        expect(find('bottom-nav-library')).not.toBeNull();
        expect(find('library-menu-btn')).toBeNull();
        expect(listDirectory).toHaveBeenCalledWith('Author/Series/Volume');
      });
      find('bottom-nav-library')!.click();
      await vi.waitFor(() => {
        expect(window.location.hash).toBe('#/library');
        expect(find('cloud-browser-view')).toBeNull();
        expect(find('library-menu-btn')).not.toBeNull();
        expect(find('bottom-nav-library')).toBeNull();
      });
      expect(listDirectory.mock.calls).toEqual([['Author/Series/Volume']]);
      finishNested(rootEntries);
      await pendingNested;
      expect(find('cloud-browser-view')).toBeNull();

      find(`quick-source-${sourceId}`)!.click();
      await vi.waitFor(() => expect(find('cloud-folder-Author')).not.toBeNull());
      expect(find('bottom-nav-library')).not.toBeNull();
      window.history.replaceState(null, '', '#/library');
      window.dispatchEvent(new PopStateEvent('popstate'));
      await vi.waitFor(() => expect(find('library-menu-btn')).not.toBeNull());
    } finally {
      render(null, host);
      host.remove();
      setConnectionStoreForTests(previousStore);
      window.history.replaceState(null, '', originalUrl);
    }
  });

  it('applies the OAuth return route before considering the last opened book', async () => {
    const originalUrl = window.location.href;
    const store = getConnectionStore();
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      await putBookMetadata(makeMeta({ pathHash: 'oauth-startup-book', lastOpenedAt: Date.now() }));
      window.history.replaceState(null, '', '/folio/#/settings');
      await store.createPendingDropboxAuth({ appKey: 'test-oauth-return' });
      window.history.replaceState(null, '', '/folio/?error=access_denied');

      render(h(App, { needRefresh: false }), host);

      await vi.waitFor(() => {
        expect(window.location.hash).toBe('#/settings');
        expect(host.querySelector('[data-testid="settings-view"]')).not.toBeNull();
      });
      expect(window.location.search).toBe('');
      expect(host.querySelector('[data-testid="reader-view"]')).toBeNull();
    } finally {
      render(null, host);
      host.remove();
      window.history.replaceState(null, '', originalUrl);
    }
  });

  it('opens the library with an empty cache and resumes reading on standalone startup', async () => {
    const origHash = window.location.hash;
    window.location.hash = '';

    // 1) No books in cache -> lands on Library with unified bottom bar (Reader tab disabled)
    const hostEmpty = document.createElement('div');
    document.body.appendChild(hostEmpty);
    try {
      render(h(App, { needRefresh: false }), hostEmpty);
      await vi.waitFor(() => {
        expect(hostEmpty.querySelector('[data-testid="app-bottom-bar"]')).not.toBeNull();
      });
      expect(hostEmpty.querySelector('[data-testid="reader-view"]')).toBeNull();
      expect(hostEmpty.querySelector('.topbar')).toBeNull();
      const appBottomBar = hostEmpty.querySelector('[data-testid="app-bottom-bar"]') as HTMLElement;
      expect(appBottomBar).not.toBeNull();
      expect(appBottomBar.querySelectorAll('.reader-bottom-bar-left > button')).toHaveLength(3);
      expect(appBottomBar.querySelector('[data-testid="library-menu-btn"]')).not.toBeNull();
      expect(appBottomBar.querySelector('[data-testid="bottom-nav-library"]')).toBeNull();
      expect(appBottomBar.querySelector('[data-testid="bottom-nav-settings"]')).not.toBeNull();
      const readerNavBtn = appBottomBar.querySelector(
        '[data-testid="bottom-nav-reader"]'
      ) as HTMLButtonElement;
      expect(readerNavBtn).not.toBeNull();
      expect(readerNavBtn.disabled).toBe(true);
    } finally {
      render(null, hostEmpty);
      hostEmpty.remove();
    }

    // 2) A standalone launch resumes a book opened through the pathless reader route.
    const meta = makeMeta({ pathHash: 'startup-book', lastOpenedAt: Date.now() });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Startup Chapter',
        html: '<p data-block="0">Welcome back</p>',
        charCount: 50,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);
    saveReaderSettings({ ...loadReaderSettings(), readingMode: 'chapter-scroll' });
    await setLaunchUrl('#/reader');

    const hostWithBook = document.createElement('div');
    document.body.appendChild(hostWithBook);
    const matchMedia = window.matchMedia.bind(window);
    const standaloneQuery = matchMedia('(display-mode: standalone)');
    const matches = vi.spyOn(standaloneQuery, 'matches', 'get').mockReturnValue(true);
    const media = vi
      .spyOn(window, 'matchMedia')
      .mockImplementation((query) =>
        query === '(display-mode: standalone)' ? standaloneQuery : matchMedia(query)
      );
    try {
      render(h(App, { needRefresh: false }), hostWithBook);
      await vi.waitFor(() => {
        expect(hostWithBook.querySelector('.reader-prose')?.textContent).toContain('Welcome back');
      });
      expect(window.location.hash).toBe('#/reader');
      expect(window.localStorage.getItem('folio-reader-standalone-book-v1')).toBe(meta.pathHash);
      await act(() => render(null, hostWithBook));
      await putBookMetadata(makeMeta({ pathHash: 'newer-book', lastOpenedAt: Date.now() + 1000 }));
      await setLaunchUrl(window.location.pathname);
      render(h(App, { needRefresh: false }), hostWithBook);
      await vi.waitFor(() => expect(window.location.hash).toBe('#/reader/startup-book'));
      await waitForReaderLoaded(hostWithBook);
      const readerEl = hostWithBook.querySelector('[data-testid="reader-view"]');
      expect(readerEl).not.toBeNull();
      expect(readerEl?.classList.contains('reader-shell-fullscreen')).toBe(false);
      expect(hostWithBook.querySelector('[data-testid="app-bottom-bar"]')).toBeNull();

      // Bottom chrome stack places progress bar & status bar directly under book text, with bottom control bar at the very bottom
      const bottomChrome = hostWithBook.querySelector('.reader-bottom-chrome') as HTMLElement;
      expect(bottomChrome).not.toBeNull();
      const stackClasses = Array.from(bottomChrome.children).map((el) => el.className);
      expect(stackClasses[0]).toContain('reader-progress-bar');
      expect(stackClasses[1]).toContain('reader-status-bar');
      expect(stackClasses[2]).toContain('reader-bottom-bar');

      // Unified bottom bar: [Library] [Menu] [Settings] on left and [Fullscreen] [Theme] [TOC] [Search] [Bookmark] on desktop right
      const bottomBar = hostWithBook.querySelector(
        '[data-testid="reader-bottom-bar"]'
      ) as HTMLElement;
      expect(bottomBar).not.toBeNull();
      const leftOrder = Array.from(
        bottomBar.querySelectorAll('.reader-bottom-bar-left > button[data-testid]')
      ).map((el) => el.getAttribute('data-testid'));
      expect(leftOrder).toEqual(['reader-library-btn', 'reader-menu-btn', 'reader-settings-btn']);
      const rightOrder = Array.from(
        bottomBar.querySelectorAll('.reader-bottom-bar-right > button[data-testid]')
      ).map((el) => el.getAttribute('data-testid'));
      expect(rightOrder).toEqual([
        'reader-fullscreen-btn',
        'reader-theme-cycle-btn',
        'toggle-toc-btn',
        'reader-search-btn',
        'reader-bookmark-btn',
      ]);
      for (const id of [...leftOrder, ...rightOrder]) {
        const btn = bottomBar.querySelector(`[data-testid="${id}"]`);
        expect(btn).not.toBeNull();
        expect(btn?.querySelector('svg')).not.toBeNull();
      }

      // Open Side Drawer: strictly non-duplicated reader tools (no Library, TOC, Settings, Jump, Search, Theme, or Fullscreen duplicates)
      (bottomBar.querySelector('[data-testid="reader-menu-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 15));
      const drawer = hostWithBook.querySelector('[data-testid="reader-drawer"]') as HTMLElement;
      expect(drawer).not.toBeNull();
      for (const dupId of [
        'drawer-library-btn',
        'drawer-toc-btn',
        'drawer-settings-btn',
        'drawer-jump-btn',
        'drawer-search-btn',
        'reader-library-btn',
        'reader-settings-btn',
        'reader-theme-cycle-btn',
        'reader-fullscreen-btn',
        'reader-search-btn',
      ]) {
        expect(drawer.querySelector(`[data-testid="${dupId}"]`)).toBeNull();
      }
      for (const id of ['toggle-info-btn', 'prev-chapter-btn', 'next-chapter-btn']) {
        const btn = drawer.querySelector(`[data-testid="${id}"]`);
        expect(btn).not.toBeNull();
        expect(btn?.querySelector('svg')).not.toBeNull();
      }
      expect(drawer.querySelector('[data-testid="reading-mode-select"]')).not.toBeNull();
      expect(drawer.querySelector('[data-testid="drawer-lang-select"]')).not.toBeNull();
      expect(drawer.querySelector('[data-testid="drawer-font-dec-btn"]')).not.toBeNull();
      expect(drawer.querySelector('[data-testid="drawer-font-inc-btn"]')).not.toBeNull();

      // Switch to paginated mode inside drawer to verify short Animation label without clipping
      const modeSelect = drawer.querySelector(
        '[data-testid="reading-mode-select"]'
      ) as HTMLSelectElement;
      modeSelect.value = 'paginated';
      modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));
      const animSelect = drawer.querySelector(
        '[data-testid="page-animation-select"]'
      ) as HTMLSelectElement;
      expect(animSelect).not.toBeNull();
      expect(
        animSelect.closest('.drawer-control-row')?.querySelector('.drawer-control-label')
          ?.textContent
      ).toBe('Animation');
    } finally {
      render(null, hostWithBook);
      hostWithBook.remove();
      media.mockRestore();
      matches.mockRestore();
      window.history.replaceState?.(null, '', origHash || '#/');
    }
  });

  it('reports actual Book Cache (0 B when empty) in Library and protects clear actions with confirmation dialogs', async () => {
    const platform = getPlatform();
    const estSpy = vi.spyOn(platform, 'estimateStorage').mockResolvedValue({
      usage: 3 * 1024 * 1024,
      quota: 50 * 1024 * 1024,
      persisted: false,
    });

    await putBookState({ pathHash: 'saved-progress', updatedAt: 500, percent: 42 });
    await putCustomAsset({
      id: 'bg-1',
      kind: 'background',
      name: 'Paper',
      fileName: 'paper.png',
      mimeType: 'image/png',
      blob: new Blob([new Uint8Array(1024)]),
      data: new ArrayBuffer(1024),
      addedAt: 500,
    });

    const libHost = document.createElement('div');
    document.body.appendChild(libHost);
    const settingsHost = document.createElement('div');
    document.body.appendChild(settingsHost);

    try {
      // 1) Library with 0 cached books reports 0 B Book Cache despite 3 MB browser usage
      render(h(LibraryView, {}), libHost);
      await vi.waitFor(() => {
        expect(libHost.querySelector('[data-testid="book-cache-size"]')?.textContent).toContain(
          '0 B'
        );
      });

      // Add pinned + unpinned book, refresh Library
      await putBookMetadata(makeMeta({ pathHash: 'pinned-book', isPinned: true, fileSize: 1000 }));
      await putBookMetadata(
        makeMeta({ pathHash: 'unpinned-book', isPinned: false, fileSize: 2000 })
      );
      await putChaptersBatch([
        {
          pathHash: 'unpinned-book',
          chapterIndex: 0,
          chapterId: 'ch0',
          title: 'Unpinned',
          html: '<p>Data</p>',
          charCount: 4,
          cumulativeCharOffset: 0,
          blockCount: 1,
        },
      ]);
      render(null, libHost);
      render(h(LibraryView, {}), libHost);
      await vi.waitFor(() => {
        const clearBtn = libHost.querySelector(
          '[data-testid="clear-unpinned-cache-btn"]'
        ) as HTMLButtonElement | null;
        expect(clearBtn).not.toBeNull();
        // The button stays disabled until the storage breakdown has loaded.
        expect(clearBtn!.disabled).toBe(false);
      });

      // Click Clear unpinned -> confirmation dialog opens; Cancel keeps unpinned book
      (
        libHost.querySelector('[data-testid="clear-unpinned-cache-btn"]') as HTMLButtonElement
      ).click();
      await vi.waitFor(() => {
        expect(libHost.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
      });
      (libHost.querySelector('[data-testid="confirm-dialog-cancel"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 15));
      expect(libHost.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
      expect(await getBookMetadata('unpinned-book')).toBeDefined();

      // Confirm Clear unpinned -> deletes ONLY unpinned book, keeps pinned book, progress, custom asset
      (
        libHost.querySelector('[data-testid="clear-unpinned-cache-btn"]') as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 15));
      (
        libHost.querySelector('[data-testid="confirm-dialog-confirm"]') as HTMLButtonElement
      ).click();
      await vi.waitFor(async () => {
        expect(await getBookMetadata('unpinned-book')).toBeUndefined();
        expect(await getBookMetadata('pinned-book')).toBeDefined();
        expect(await getBookState('saved-progress')).toBeDefined();
        expect(await listCustomAssets()).toHaveLength(1);
      });

      // 2) Settings -> Device-Local App & Service Data reporting & confirmation-protected reset
      await act(() => render(h(SettingsView, {}), settingsHost));
      await openSettingsGroup(settingsHost, 'device', 'service');
      await vi.waitFor(() => {
        expect(
          settingsHost.querySelector('[data-testid="app-service-data-section"]')
        ).not.toBeNull();
        // 'saved-progress' state + evicted 'unpinned-book' preserved in progressIndex = 2 entries
        expect(
          settingsHost.querySelector('[data-testid="service-data-progress"]')?.textContent
        ).toContain('2 book(s)');
        expect(
          settingsHost.querySelector('[data-testid="service-data-assets"]')?.textContent
        ).toContain('1 item(s)');
      });

      await clickSettings(settingsHost, '[data-testid="clear-service-data-btn"]');
      expect(settingsHost.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
      await clickSettings(settingsHost, '[data-testid="confirm-dialog-cancel"]');
      expect(await getBookState('saved-progress')).toBeDefined();
      expect(await listCustomAssets()).toHaveLength(1);

      await clickSettings(settingsHost, '[data-testid="clear-service-data-btn"]');
      await clickSettings(settingsHost, '[data-testid="confirm-dialog-confirm"]');
      await vi.waitFor(async () => {
        expect(await getBookState('saved-progress')).toBeUndefined();
        expect(await listCustomAssets()).toHaveLength(0);
        expect(await getBookMetadata('pinned-book')).toBeDefined();
      });
    } finally {
      estSpy.mockRestore();
      render(null, libHost);
      render(null, settingsHost);
      libHost.remove();
      settingsHost.remove();
    }
  });

  it('shows global drag-and-drop overlay on both Library and Reader without flicker and opens dropped books in Reader', async () => {
    const fb2A = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info>
    <author><first-name>Arthur</first-name><last-name>Clarke</last-name></author>
    <book-title>Dropped Book Alpha</book-title>
  </title-info></description>
  <body><section><title><p>Ch 1</p></title><p>Alpha dropped content.</p></section></body>
</FictionBook>`;
    const fb2B = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info>
    <author><first-name>Ursula</first-name><last-name>Le Guin</last-name></author>
    <book-title>Dropped Book Beta</book-title>
  </title-info></description>
  <body><section><title><p>Ch 1</p></title><p>Beta dropped content.</p></section></body>
</FictionBook>`;

    window.location.hash = '#/library';
    const host = document.createElement('div');
    document.body.appendChild(host);

    const makeDragEvent = (type: string, files: File[] = []) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        dataTransfer: unknown;
      };
      ev.dataTransfer = {
        types: ['Files'],
        files,
        dropEffect: 'none',
      };
      return ev;
    };

    try {
      render(h(App, { needRefresh: false }), host);
      // Wait until the Library has fully loaded (storage breakdown resolved,
      // so the cache-size label flips from '—' to a byte value) so App-level
      // drag listeners are registered before we dispatch events.
      await vi.waitFor(() => {
        const cacheSize = host.querySelector('[data-testid="book-cache-size"]');
        expect(cacheSize).not.toBeNull();
        expect(cacheSize!.textContent).not.toContain('—');
      });

      // Nested dragenter/dragleave on Library stays visible until final dragleave (no flicker).
      window.dispatchEvent(makeDragEvent('dragenter'));
      window.dispatchEvent(makeDragEvent('dragenter'));
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-dropzone"]')).not.toBeNull();
      });

      window.dispatchEvent(makeDragEvent('dragleave'));
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-dropzone"]')).not.toBeNull();
      });

      window.dispatchEvent(makeDragEvent('dragleave'));
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-dropzone"]')).toBeNull();
      });

      // Drop book Alpha while on Library -> opens directly in Reader.
      const fileA = new File([fb2A], 'Alpha.fb2', { type: 'application/xml' });
      window.dispatchEvent(makeDragEvent('drop', [fileA]));
      await vi.waitFor(
        () => {
          expect(window.location.hash.startsWith('#/reader/')).toBe(true);
          expect(host.querySelector('[data-testid="reader-view"]')).not.toBeNull();
        },
        { timeout: 5000, interval: 10 }
      );
      await waitForReaderLoaded(host);

      const hashAfterAlpha = window.location.hash;
      expect(hashAfterAlpha.startsWith('#/reader/')).toBe(true);
      expect(host.querySelector('[data-testid="book-dropzone"]')).toBeNull();

      // Drag over Reader -> global drop overlay activates over Reader too.
      window.dispatchEvent(makeDragEvent('dragenter'));
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-dropzone"]')).not.toBeNull();
      });

      // Drop book Beta directly onto Reader -> switches Reader to book Beta!
      const fileB = new File([fb2B], 'Beta.fb2', { type: 'application/xml' });
      window.dispatchEvent(makeDragEvent('drop', [fileB]));
      await vi.waitFor(
        () => {
          expect(window.location.hash).not.toBe(hashAfterAlpha);
        },
        { timeout: 5000, interval: 10 }
      );
      await waitForReaderLoaded(host);
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="book-dropzone"]')).toBeNull();
      });

      expect(window.location.hash.startsWith('#/reader/')).toBe(true);
      expect(window.location.hash).not.toBe(hashAfterAlpha);
      expect(host.querySelector('[data-testid="book-dropzone"]')).toBeNull();

      // Drag over Settings does NOT trigger the drop overlay.
      window.location.hash = '#/settings';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await new Promise((r) => setTimeout(r, 30));
      window.dispatchEvent(makeDragEvent('dragenter'));
      await new Promise((r) => setTimeout(r, 10));
      expect(host.querySelector('[data-testid="book-dropzone"]')).toBeNull();
    } finally {
      render(null, host);
      host.remove();
    }
  });
});
