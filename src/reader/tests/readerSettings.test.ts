import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetOverlayHistoryForTests } from '@/router/overlayHistory';
import { ReaderView, resolveDesktopExitFullscreenCompact } from '@/components/reader/ReaderView';
import { SettingsView } from '@/components/SettingsView';
import {
  DEFAULT_TAP_ZONES,
  loadDeviceSettings,
  loadReaderSettings,
  loadSyncedSettings,
  putAssetsBatch,
  putBookMetadata,
  putChaptersBatch,
  saveReaderSettings,
} from '@/storage';
import { clampColumnWidthPx } from '@/reader/scrollChrome';
import {
  makeMeta,
  renderLightReader,
  clickSettings,
  openSettingsGroup,
  createSettingsReaderHosts,
  waitForReaderLoaded,
  resetReaderTestState,
} from './readerFixtures';

describe('reader settings', () => {
  beforeEach(resetReaderTestState);

  it('persists tap grid defaults (bottomCenter -> toggleChrome) and overrides in ReaderSettings', () => {
    const defaults = loadReaderSettings();
    expect(defaults.readingMode).toBe('paginated');
    expect(defaults.tapZones).toEqual(DEFAULT_TAP_ZONES);
    expect(defaults.tapZones.bottomCenter).toBe('toggleChrome');

    saveReaderSettings({
      ...defaults,
      readingMode: 'continuous-scroll',
      fontSize: 22,
      tapZones: { ...defaults.tapZones, bottomCenter: 'bookmark' },
    });

    const reloaded = loadReaderSettings();
    expect(reloaded.readingMode).toBe('continuous-scroll');
    expect(reloaded.fontSize).toBe(22);
    expect(reloaded.tapZones.bottomCenter).toBe('bookmark');
  });

  it('blurs toolbar controls after interaction and hides mobile exit-fullscreen pill when a tap zone handles fullscreen', async () => {
    const meta = makeMeta({
      pathHash: 'polish-reader-book',
      chapterCount: 1,
      chapterWeights: [1200],
    });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Polish Ch',
        html: '<p data-block="0">Body text</p>',
        charCount: 120,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    const base = loadReaderSettings();
    saveReaderSettings({
      ...base,
      readingMode: 'paginated',
      enableTapZones: true,
      tapZones: { ...DEFAULT_TAP_ZONES, middleCenter: 'toggleChrome' },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    let isFullscreen = false;
    const renderView = () =>
      render(
        h(ReaderView, {
          pathHash: meta.pathHash,
          themeMode: 'light',
          onCycleTheme: () => {},
          isFullscreen,
          onFullscreenChange: (next) => {
            isFullscreen = next;
            renderView();
          },
        }),
        host
      );

    try {
      renderView();
      await waitForReaderLoaded(host);

      // Bottom-bar theme button blurs after interaction
      const themeBtn = host.querySelector(
        '[data-testid="reader-theme-cycle-btn"]'
      ) as HTMLButtonElement;
      themeBtn.focus();
      expect(document.activeElement).toBe(themeBtn);
      themeBtn.click();
      expect(document.activeElement).not.toBe(themeBtn);

      // Open side drawer to verify animation select blur & mobile fullscreen toggle
      (host.querySelector('[data-testid="reader-menu-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 15));

      const animSelect = host.querySelector(
        '[data-testid="page-animation-select"]'
      ) as HTMLSelectElement;
      animSelect.focus();
      expect(document.activeElement).toBe(animSelect);
      animSelect.value = 'fade';
      animSelect.dispatchEvent(new Event('change', { bubbles: true }));
      expect(document.activeElement).not.toBe(animSelect);

      // On mobile with toggleChrome tap zone active, bottom-bar Fullscreen button is omitted.
      expect(host.querySelector('[data-testid="reader-fullscreen-btn"]')).toBeNull();

      // Disabling fullscreen tap zone restores bottom-bar Fullscreen button and fallback exit button.
      saveReaderSettings({
        ...loadReaderSettings(),
        tapZones: { ...DEFAULT_TAP_ZONES, middleCenter: 'none', bottomCenter: 'none' },
      });
      await new Promise((r) => setTimeout(r, 20));
      const fsBtn = host.querySelector(
        '[data-testid="reader-fullscreen-btn"]'
      ) as HTMLButtonElement;
      expect(fsBtn).not.toBeNull();
      fsBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(isFullscreen).toBe(true);
      expect(host.querySelector('[data-testid="exit-fullscreen-btn"]')).not.toBeNull();

      // Re-enabling toggleChrome tap zone while fullscreen hides floating exit pill cleanly.
      saveReaderSettings({
        ...loadReaderSettings(),
        tapZones: { ...DEFAULT_TAP_ZONES, middleCenter: 'toggleChrome' },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('[data-testid="exit-fullscreen-btn"]')).toBeNull();
    } finally {
      render(null, host);
      host.remove();
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
    }
  });

  it('clamps desktop column width to live viewport width (up to 2560px+) and disables slider when Auto is checked', async () => {
    expect(clampColumnWidthPx(1800, 2560)).toBe(1800);
    expect(clampColumnWidthPx(1800, 1280)).toBe(1280);
    expect(clampColumnWidthPx(200, 1280)).toBe(400);

    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 2560, configurable: true });
    saveReaderSettings({ ...loadReaderSettings(), desktopMaxWidthMode: 'auto' });

    const host = document.createElement('div');
    document.body.appendChild(host);

    try {
      await act(() => render(h(SettingsView, {}), host));
      await openSettingsGroup(host, 'page', 'desktopWidth');

      const autoCb = host.querySelector(
        '[data-testid="desktop-width-auto-checkbox"]'
      ) as HTMLInputElement;
      const slider = host.querySelector('[data-testid="typography-max-width"]') as HTMLInputElement;
      expect(autoCb.checked).toBe(true);
      expect(slider.disabled).toBe(true);
      expect(slider.max).toBe('2560');
      expect(host.querySelector('[data-testid="settings-live-preview"]')).toBeNull();

      await act(() => autoCb.click());
      expect(slider.disabled).toBe(false);

      await act(() => {
        slider.value = '1900';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(host.querySelector('[data-testid="settings-live-preview"]')).toBeNull();
      await clickSettings(host, '[data-testid="settings-draft-apply"]');
      expect(loadReaderSettings().desktopMaxWidthPx).toBe(1900);

      await act(() => {
        Object.defineProperty(window, 'innerWidth', { value: 1100, configurable: true });
        window.dispatchEvent(new Event('resize'));
      });
      await clickSettings(host, '#settings-group-desktopWidth');
      expect(
        host.querySelector<HTMLInputElement>('[data-testid="typography-max-width"]')?.max
      ).toBe('1100');
    } finally {
      render(null, host);
      host.remove();
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
    }
  });

  it('toggles device-local extendedReadingArea in SettingsView and applies reader-shell-extended only in fullscreen', async () => {
    const meta = makeMeta({ pathHash: 'safe-area-book', chapterCount: 1, chapterWeights: [1024] });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Safe Area Chapter',
        html: '<p data-block="0">Safe area test content.</p>',
        charCount: 30,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const { settingsHost, readerHost, showSettings, dispose } = createSettingsReaderHosts();

    try {
      await showSettings('reader', 'controls');

      const checkbox = settingsHost.querySelector(
        '[data-testid="device-extended-reading-area"]'
      ) as HTMLInputElement;
      expect(checkbox).not.toBeNull();
      expect(checkbox.checked).toBe(false);
      expect(loadDeviceSettings().extendedReadingArea).toBe(false);

      // Render non-fullscreen ReaderView with extendedReadingArea=false -> no reader-shell-extended
      const renderReader = (isFullscreen: boolean) =>
        renderLightReader(readerHost, meta.pathHash, isFullscreen);

      renderReader(false);
      await waitForReaderLoaded(readerHost);
      const shell = readerHost.querySelector('[data-testid="reader-view"]') as HTMLElement;
      expect(shell.classList.contains('reader-shell-extended')).toBe(false);

      // Enable extendedReadingArea via SettingsView checkbox
      await act(() => checkbox.click());
      await clickSettings(settingsHost, '[data-testid="settings-draft-apply"]');
      expect(loadDeviceSettings().extendedReadingArea).toBe(true);
      expect(loadSyncedSettings() as unknown as Record<string, unknown>).not.toHaveProperty(
        'extendedReadingArea'
      );

      // Non-fullscreen stays safe (no reader-shell-extended)
      renderReader(false);
      await new Promise((r) => setTimeout(r, 20));
      expect(shell.classList.contains('reader-shell-fullscreen')).toBe(false);
      expect(shell.classList.contains('reader-shell-extended')).toBe(false);

      // Fullscreen applies reader-shell-extended
      renderReader(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(shell.classList.contains('reader-shell-fullscreen')).toBe(true);
      expect(shell.classList.contains('reader-shell-extended')).toBe(true);
    } finally {
      dispose();
    }
  });

  it('normalizes book lang for Russian hyphenation and closes topmost Reader overlays on popstate without leaving Reader', async () => {
    resetOverlayHistoryForTests();
    const origHash = window.location.hash;
    window.history.replaceState({}, '', '#/reader/back-stack-book');

    const meta = makeMeta({
      pathHash: 'back-stack-book',
      language: 'rus',
      coverAssetId: 'cov-1',
      chapterCount: 1,
      chapterWeights: [500],
    });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Chapter',
        html: '<p data-block="0">Текст на русском языке для проверки переносов.</p>',
        charCount: 50,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);
    await putAssetsBatch([
      {
        pathHash: meta.pathHash,
        assetId: 'cov-1',
        mimeType: 'image/png',
        blob: new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
        data: new Uint8Array([137, 80, 78, 71]).buffer,
      },
    ]);

    const origCreateObjUrl = URL.createObjectURL;
    const origRevokeObjUrl = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:mock-cover';
    URL.revokeObjectURL = () => {};

    const host = document.createElement('div');
    document.body.appendChild(host);

    try {
      render(
        h(ReaderView, {
          pathHash: meta.pathHash,
          themeMode: 'light',
          onCycleTheme: () => {},
          isFullscreen: false,
          onFullscreenChange: () => {},
        }),
        host
      );
      await vi.waitFor(() => {
        const shellEl = host.querySelector('[data-testid="reader-view"]');
        expect(shellEl?.getAttribute('lang')).toBe('ru');
        expect(host.querySelector('[data-testid="reader-menu-btn"]')).not.toBeNull();
      });

      const shell = host.querySelector('[data-testid="reader-view"]') as HTMLElement;
      expect(shell.getAttribute('lang')).toBe('ru');

      // Open Side Drawer -> Book Properties -> Cover Lightbox
      (host.querySelector('[data-testid="reader-menu-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('[data-testid="reader-drawer"]')).not.toBeNull();

      (host.querySelector('[data-testid="toggle-info-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 30));
      expect(host.querySelector('[data-testid="reader-drawer"]')).toBeNull();
      expect(host.querySelector('[data-testid="book-info-panel"]')).not.toBeNull();

      (host.querySelector('[data-testid="properties-cover-btn"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('[data-testid="cover-lightbox"]')).not.toBeNull();
      const lightboxDepth = window.history.state?.folioOverlayDepth;
      expect(lightboxDepth).toBe(2);

      // First Back swipe closes ONLY Cover Lightbox, keeping Book Properties open
      window.history.replaceState({ folioOverlayDepth: 1 }, '', '#/reader/back-stack-book');
      window.dispatchEvent(new PopStateEvent('popstate', { state: { folioOverlayDepth: 1 } }));
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('[data-testid="cover-lightbox"]')).toBeNull();
      expect(host.querySelector('[data-testid="book-info-panel"]')).not.toBeNull();

      // Second Back swipe closes Book Properties, keeping Reader open
      window.history.replaceState({}, '', '#/reader/back-stack-book');
      window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
      await new Promise((r) => setTimeout(r, 20));
      expect(host.querySelector('[data-testid="book-info-panel"]')).toBeNull();
      expect(window.location.hash).toBe('#/reader/back-stack-book');
    } finally {
      render(null, host);
      host.remove();
      URL.createObjectURL = origCreateObjUrl;
      URL.revokeObjectURL = origRevokeObjUrl;
      resetOverlayHistoryForTests();
      window.history.replaceState({}, '', origHash || '#/');
    }
  });

  it('hides chapter header in fullscreen by default and respects Settings showHeaderInFullscreen + paragraphSpacing', async () => {
    const meta = makeMeta({ pathHash: 'header-fs-book', chapterCount: 1, chapterWeights: [500] });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Header Test Chapter',
        html: '<p data-block="0">First paragraph.</p><p data-block="1">Second paragraph.</p>',
        charCount: 40,
        cumulativeCharOffset: 0,
        blockCount: 2,
      },
    ]);

    const { settingsHost, readerHost, showSettings, dispose } = createSettingsReaderHosts();

    try {
      await showSettings('text', 'paragraphs');
      const spacing = settingsHost.querySelector<HTMLInputElement>(
        '[data-testid="typography-paragraph-spacing"]'
      )!;
      expect(spacing.value).toBe('0.2');
      await act(() => {
        spacing.value = '0.45';
        spacing.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await clickSettings(settingsHost, '[data-testid="settings-draft-apply"]');
      expect(loadReaderSettings().typography.paragraphSpacing).toBe(0.45);

      const renderReader = (isFullscreen: boolean) =>
        renderLightReader(readerHost, meta.pathHash, isFullscreen);

      // Non-fullscreen: header visible
      renderReader(false);
      await waitForReaderLoaded(readerHost);

      // Fullscreen with default showHeaderInFullscreen=false: header hidden
      renderReader(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(readerHost.querySelector('[data-testid="reader-compact-header"]')).toBeNull();

      await openSettingsGroup(settingsHost, 'reader', 'reading');
      const headerToggle = settingsHost.querySelector<HTMLInputElement>(
        '[data-testid="settings-show-header-fullscreen"]'
      )!;
      expect(headerToggle.checked).toBe(false);
      await act(() => headerToggle.click());
      await clickSettings(settingsHost, '[data-testid="settings-draft-apply"]');
      expect(loadReaderSettings().showHeaderInFullscreen).toBe(true);
      await vi.waitFor(() =>
        expect(readerHost.querySelector('[data-testid="reader-compact-header"]')).not.toBeNull()
      );
    } finally {
      dispose();
    }
  });

  it('places desktop exit-fullscreen button in outer margin when gutter >= 190px and collapses to compact translucent × when narrow', async () => {
    expect(
      resolveDesktopExitFullscreenCompact({
        isMobileViewport: false,
        windowWidth: 1280,
        columnRight: 1020,
        desktopMaxWidthMode: 'custom',
        desktopMaxWidthPx: 760,
      })
    ).toBe(false);

    expect(
      resolveDesktopExitFullscreenCompact({
        isMobileViewport: false,
        windowWidth: 1280,
        columnRight: 1120,
        desktopMaxWidthMode: 'custom',
        desktopMaxWidthPx: 960,
      })
    ).toBe(true);

    expect(
      resolveDesktopExitFullscreenCompact({
        isMobileViewport: true,
        windowWidth: 390,
        columnRight: 390,
        desktopMaxWidthMode: 'auto',
        desktopMaxWidthPx: 760,
      })
    ).toBe(false);

    const meta = makeMeta({
      pathHash: 'desktop-exit-gutter-book',
      chapterCount: 1,
      chapterWeights: [600],
    });
    await putBookMetadata(meta);
    await putChaptersBatch([
      {
        pathHash: meta.pathHash,
        chapterIndex: 0,
        chapterId: 'ch-0',
        title: 'Desktop Gutter Test',
        html: '<p data-block="0">Wide monitor reading test.</p>',
        charCount: 100,
        cumulativeCharOffset: 0,
        blockCount: 1,
      },
    ]);

    const origInnerWidth = window.innerWidth;
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
      saveReaderSettings({
        ...loadReaderSettings(),
        readingMode: 'paginated',
        desktopMaxWidthMode: 'custom',
        desktopMaxWidthPx: 760,
      });

      render(
        h(ReaderView, {
          pathHash: meta.pathHash,
          themeMode: 'light',
          onCycleTheme: () => {},
          isFullscreen: true,
          onFullscreenChange: () => {},
        }),
        host
      );
      await new Promise((r) => setTimeout(r, 40));

      const wideBtn = host.querySelector(
        '[data-testid="exit-fullscreen-btn"]'
      ) as HTMLButtonElement;
      expect(wideBtn).not.toBeNull();
      expect(wideBtn.closest('.reader-article-frame')).toBeNull();
      expect(wideBtn.classList.contains('fullscreen-exit-pill-desktop')).toBe(true);
      expect(wideBtn.classList.contains('fullscreen-exit-pill-compact')).toBe(false);
      expect(wideBtn.getAttribute('data-compact')).toBe('false');
      expect(wideBtn.textContent?.trim()).toBe('Exit Fullscreen');

      // Full-width / narrow right gutter (< 190px) -> collapses to translucent compact × with accessible label
      saveReaderSettings({
        ...loadReaderSettings(),
        desktopMaxWidthMode: 'auto',
      });
      await new Promise((r) => setTimeout(r, 40));

      const compactBtn = host.querySelector(
        '[data-testid="exit-fullscreen-btn"]'
      ) as HTMLButtonElement;
      expect(compactBtn).not.toBeNull();
      expect(compactBtn.classList.contains('fullscreen-exit-pill-compact')).toBe(true);
      expect(compactBtn.getAttribute('data-compact')).toBe('true');
      expect(compactBtn.textContent?.trim()).toBe('×');
      expect(compactBtn.getAttribute('aria-label')).toBe('Exit Fullscreen');
      expect(compactBtn.getAttribute('title')).toBe('Exit Fullscreen');

      // Shrinking window width below threshold with custom width also collapses on resize
      saveReaderSettings({
        ...loadReaderSettings(),
        desktopMaxWidthMode: 'custom',
        desktopMaxWidthPx: 760,
      });
      Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true });
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 40));

      const resizedBtn = host.querySelector(
        '[data-testid="exit-fullscreen-btn"]'
      ) as HTMLButtonElement;
      expect(resizedBtn.classList.contains('fullscreen-exit-pill-compact')).toBe(true);
      expect(resizedBtn.textContent?.trim()).toBe('×');
    } finally {
      render(null, host);
      host.remove();
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
    }
  });
});
