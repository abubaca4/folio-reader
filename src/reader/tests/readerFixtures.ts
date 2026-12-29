import 'fake-indexeddb/auto';
import { deleteTestDatabases } from '@/storage/tests/database';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, vi } from 'vitest';
import { App } from '@/App';
import { ReaderView } from '@/components/reader/ReaderView';
import { SettingsView } from '@/components/SettingsView';
import {
  clearFolioDBDataForTests,
  resetFolioDBForTests,
  resetSettingsMemoryFallbackForTests,
} from '@/storage';
import type { BookMetadata } from '@/types/book';

export function makeMeta(overrides?: Partial<BookMetadata>): BookMetadata {
  return {
    pathHash: 'book-1',
    relativePath: 'local/book-1.fb2',
    fileName: 'book-1.fb2',
    format: 'fb2',
    title: 'Test Book',
    authors: ['Author'],
    genres: [],
    chapterCount: 3,
    totalChars: 6000,
    fileSize: 1024,
    isPinned: false,
    lastOpenedAt: 1000,
    addedAt: 1000,
    chapterWeights: [1500, 3000, 1500],
    chapterIds: ['intro', 'body-1', 'epilogue'],
    toc: [],
    ...overrides,
  };
}

export function renderLightReader(host: HTMLElement, pathHash: string, isFullscreen: boolean) {
  render(
    h(ReaderView, {
      pathHash,
      themeMode: 'light',
      onCycleTheme: () => {},
      isFullscreen,
      onFullscreenChange: () => {},
    }),
    host
  );
}

export function clickSettings(host: HTMLElement, selector: string) {
  return act(() => host.querySelector<HTMLElement>(selector)!.click());
}

export async function openSettingsGroup(host: HTMLElement, section: string, group: string) {
  await clickSettings(host, `#settings-section-${section}`);
  await clickSettings(host, `#settings-group-${group}`);
}

export function createSettingsReaderHosts() {
  const settingsHost = document.body.appendChild(document.createElement('div'));
  const readerHost = document.body.appendChild(document.createElement('div'));
  return {
    settingsHost,
    readerHost,
    async showSettings(section: string, group: string) {
      await act(() => render(h(SettingsView, {}), settingsHost));
      await openSettingsGroup(settingsHost, section, group);
    },
    dispose() {
      render(null, settingsHost);
      render(null, readerHost);
      settingsHost.remove();
      readerHost.remove();
    },
  };
}

export async function waitForReaderLoaded(container: HTMLElement): Promise<void> {
  await vi.waitFor(
    () => {
      // Chapter prose only renders once book + chapter have loaded from IDB
      // (the compact header is absent in fullscreen by default, so it cannot
      // serve as the load marker there).
      expect(container.querySelector('.reader-prose')).not.toBeNull();
    },
    { timeout: 5000, interval: 10 }
  );
}

export function mockMobileChromeHeights(headerHeight: number, bottomHeight: number) {
  return vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.classList.contains('reader-bottom-chrome')) return bottomHeight;
    return this.getAttribute('data-testid') === 'reader-compact-header' ? headerHeight : 0;
  });
}

export function renderAppShell(host: HTMLElement): HTMLElement {
  render(h(App, { needRefresh: false }), host);
  return host.querySelector<HTMLElement>('.app-shell')!;
}

export async function resetReaderTestState() {
  await new Promise((r) => setTimeout(r, 0));
  await clearFolioDBDataForTests();
  resetFolioDBForTests();
  await deleteTestDatabases();
  resetSettingsMemoryFallbackForTests();
  if (typeof window.localStorage?.clear === 'function') {
    window.localStorage.clear();
  }
}
