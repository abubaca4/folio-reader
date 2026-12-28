// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import {
  clearFolioDBDataForTests,
  putCoverThumbnail,
  putPersistedProgressIndex,
  putPersistedTombstones,
  resetFolioDBForTests,
} from '@/storage/db';
import {
  loadDeviceSettings,
  loadReaderSettings,
  loadSyncedSettings,
  resetAllSettingsToDefaults,
  saveDeviceSettings,
  updateReaderSettings,
} from '@/storage/settingsStore';
import type { ProgressIndexEntry } from '@/sync/bookIdentity';
import { balanceSettingsColumns, SETTINGS_CARD_IDS, SettingsView } from './SettingsView';

afterEach(async () => {
  await clearFolioDBDataForTests();
  await resetFolioDBForTests();
});

function resizeSettingsViewport(width: number) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  window.dispatchEvent(new Event('resize'));
}

it('applies mobile reading preferences only to this device and shows them on desktop', async () => {
  const width = window.innerWidth;
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const click = (selector: string) => act(() => host.querySelector<HTMLElement>(selector)!.click());
  const prompt = '[data-testid="settings-ask-document-layout"]';
  const markdownImages = '[data-testid="settings-load-markdown-images"]';
  const brokenImages = () =>
    host.querySelector<HTMLSelectElement>('[data-testid="settings-broken-images"]')!;
  try {
    resizeSettingsViewport(390);
    await act(() => render(h(SettingsView, {}), host));
    await click('#settings-section-reader');
    await click('#settings-group-reading');
    expect(host.querySelector<HTMLInputElement>(prompt)?.checked).toBe(false);
    expect(host.querySelector<HTMLInputElement>(markdownImages)?.checked).toBe(false);
    expect(brokenImages().value).toBe('show');
    await click(prompt);
    await click(markdownImages);
    await act(() => {
      brokenImages().value = 'skip';
      brokenImages().dispatchEvent(new Event('change', { bubbles: true }));
    });
    const synced = loadSyncedSettings();
    expect(loadDeviceSettings()).toMatchObject({
      askDocumentLayout: false,
      brokenImages: 'show',
      loadMarkdownImages: false,
    });
    await click('[data-testid="settings-draft-apply"]');
    expect(loadDeviceSettings()).toMatchObject({
      askDocumentLayout: true,
      brokenImages: 'skip',
      loadMarkdownImages: true,
    });
    expect(loadSyncedSettings()).toEqual(synced);

    await act(() => resizeSettingsViewport(1280));
    expect(host.querySelector<HTMLInputElement>(prompt)?.checked).toBe(true);
    expect(host.querySelector<HTMLInputElement>(markdownImages)?.checked).toBe(true);
    expect(brokenImages().value).toBe('skip');
    await click(prompt);
    expect(loadDeviceSettings().askDocumentLayout).toBe(false);
    await click(markdownImages);
    expect(loadDeviceSettings().loadMarkdownImages).toBe(false);
  } finally {
    render(null, host);
    resizeSettingsViewport(width);
    host.remove();
    resetAllSettingsToDefaults();
  }
});

it('keeps typography changes on cancellation and resets only after confirmation', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const before = loadDeviceSettings().desktopBodySizePx;
  saveDeviceSettings({ ...loadDeviceSettings(), desktopBodySizePx: 34 });
  const click = (id: string) =>
    act(() => {
      host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click();
    });
  try {
    await act(() => render(h(SettingsView, {}), host));
    await click('reset-all-typography');
    expect(loadDeviceSettings().desktopBodySizePx).toBe(34);
    await click('confirm-dialog-cancel');
    expect(loadDeviceSettings().desktopBodySizePx).toBe(34);
    await click('reset-all-typography');
    await click('confirm-dialog-confirm');
    expect(loadDeviceSettings().desktopBodySizePx).toBe(before);
  } finally {
    render(null, host);
    host.remove();
    resetAllSettingsToDefaults();
  }
});

it('shows and edits all three font sizes in the active viewport profile', async () => {
  const width = window.innerWidth;
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const desktopSizes = { desktopBodySizePx: 42, desktopHeadingSizePx: 47, desktopStatusSizePx: 28 };
  saveDeviceSettings({ ...loadDeviceSettings(), ...desktopSizes });
  const groups = ['body', 'heading', 'status'] as const;
  const slider = (group: (typeof groups)[number]) =>
    host.querySelector<HTMLInputElement>(`[data-testid="${group}-font-size"]`)!;
  const click = async (element: HTMLElement) => {
    await act(() => {
      element.click();
    });
  };
  const selectMobileFont = async (group: (typeof groups)[number]) => {
    if (slider(group)) return;
    if (
      host.querySelector('[data-testid="settings-mobile-back"]') &&
      !host.querySelector('#settings-group-body')
    ) {
      await click(host.querySelector<HTMLButtonElement>('[data-testid="settings-mobile-back"]')!);
    }
    const text = host.querySelector<HTMLButtonElement>('#settings-section-text');
    if (text) await click(text);
    await click(host.querySelector<HTMLButtonElement>(`#settings-group-${group}`)!);
  };
  const readSize = (group: (typeof groups)[number]) => {
    const { min, max, value } = slider(group);
    return [Number(min), Number(max), Number(value)];
  };
  const readDesktopSizes = () => groups.map(readSize);
  const readMobileSizes = async () => {
    const sizes: number[][] = [];
    for (const group of groups) {
      await selectMobileFont(group);
      sizes.push(readSize(group));
    }
    return sizes;
  };
  const setSize = async (group: (typeof groups)[number], value: number) => {
    const input = slider(group);
    input.value = String(value);
    await act(() => {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const apply = host.querySelector<HTMLButtonElement>('[data-testid="settings-draft-apply"]');
    if (apply) await click(apply);
  };
  try {
    resizeSettingsViewport(390);
    await act(() => render(h(SettingsView, {}), host));
    expect(host.querySelector('input[type=range]')).toBeNull();
    expect(await readMobileSizes()).toEqual([
      [12, 35, 18],
      [14, 23, 22],
      [10, 26, 12],
    ]);
    await selectMobileFont('body');
    await setSize('body', 34);
    await selectMobileFont('heading');
    expect(slider('heading').max).toBe('40');
    await setSize('heading', 39);
    await selectMobileFont('status');
    await setSize('status', 25);
    const mobileSizes = { mobileBodySizePx: 34, mobileHeadingSizePx: 39, mobileStatusSizePx: 25 };
    expect(loadDeviceSettings()).toMatchObject({ ...mobileSizes, ...desktopSizes });

    await act(() => resizeSettingsViewport(320));
    expect(await readMobileSizes()).toEqual([
      [12, 29, 29],
      [14, 37, 37],
      [10, 22, 22],
    ]);
    expect(loadDeviceSettings()).toMatchObject(mobileSizes);

    await act(() => resizeSettingsViewport(768));
    await vi.waitFor(() =>
      expect(readDesktopSizes()).toEqual([
        [12, 56, 42],
        [14, 64, 47],
        [10, 32, 28],
      ])
    );
    await setSize('body', 53);
    await setSize('heading', 62);
    await setSize('status', 31);
    expect(loadDeviceSettings()).toMatchObject({
      ...mobileSizes,
      desktopBodySizePx: 53,
      desktopHeadingSizePx: 62,
      desktopStatusSizePx: 31,
    });

    await act(() => resizeSettingsViewport(390));
    expect(await readMobileSizes()).toEqual([
      [12, 35, 34],
      [14, 40, 39],
      [10, 26, 25],
    ]);
    await click(host.querySelector<HTMLButtonElement>('[data-testid="settings-mobile-back"]')!);
    expect(document.activeElement?.id).toBe('settings-group-status');
    await click(host.querySelector<HTMLButtonElement>('[data-testid="settings-mobile-back"]')!);
    expect(document.activeElement?.id).toBe('settings-section-text');
  } finally {
    render(null, host);
    resizeSettingsViewport(width);
    host.remove();
    resetAllSettingsToDefaults();
  }
});

it('previews mobile edits, discards cancelled groups and applies only edited fields', async () => {
  const width = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  const byId = <T extends HTMLElement = HTMLButtonElement>(id: string) =>
    host.querySelector<T>(`[data-testid="${id}"]`)!;
  const click = async (element: HTMLElement) => {
    await act(() => {
      element.click();
    });
  };
  const edit = async (input: HTMLInputElement, value: string) => {
    input.value = value;
    await act(() => {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  try {
    await act(() => render(h(SettingsView, {}), host));
    await click(host.querySelector('#settings-section-text')!);
    await click(host.querySelector('#settings-group-body')!);
    expect(byId('settings-draft-apply').disabled).toBe(true);
    await edit(byId<HTMLInputElement>('body-font-size'), '24');
    expect(loadDeviceSettings().mobileBodySizePx).toBe(18);
    const preview = byId<HTMLElement>('settings-live-preview');
    expect(preview.querySelector('div')?.style.fontSize).toBe('24px');
    await click(byId('settings-draft-cancel'));
    expect(loadDeviceSettings().mobileBodySizePx).toBe(18);

    await click(host.querySelector('#settings-group-body')!);
    await edit(byId<HTMLInputElement>('body-font-size'), '25');
    const lineHeight = byId<HTMLInputElement>('body-line-height');
    await edit(lineHeight, '1.73');
    await act(() => {
      lineHeight.dispatchEvent(new FocusEvent('blur'));
    });
    expect(lineHeight.value).toBe('1.75');
    const step =
      byId<HTMLInputElement>('body-font-size').parentElement!.querySelector('button:last-child')!;
    for (const [type, clientY] of [
      ['pointerdown', 20],
      ['pointermove', 52],
      ['pointerup', 62],
    ] as const) {
      step.dispatchEvent(
        new PointerEvent(type, { bubbles: true, pointerType: 'touch', isPrimary: true, clientY })
      );
    }
    expect(byId<HTMLInputElement>('body-font-size').value).toBe('25');

    await act(() => {
      updateReaderSettings((latest) => ({
        ...latest,
        typography: { ...latest.typography, body: { ...latest.typography.body, italic: true } },
      }));
    });
    await click(byId('settings-draft-apply'));
    const saved = loadReaderSettings();
    expect(saved.mobileBodySizePx).toBe(25);
    expect(saved.typography.body).toMatchObject({ lineHeight: 1.75, italic: true });
  } finally {
    render(null, host);
    host.remove();
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
    resetAllSettingsToDefaults();
  }
});

it('ignores a vertical swipe on background opacity and cancels a horizontal preview', async () => {
  const width = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
  const host = document.createElement('div');
  document.body.appendChild(host);
  resetAllSettingsToDefaults();
  updateReaderSettings((prev) => ({
    ...prev,
    lightProfile: {
      ...prev.lightProfile,
      backgroundAssetId: 'preview-image',
      backgroundOpacity: 0.25,
    },
  }));
  const click = async (id: string) => {
    await act(() => {
      host.querySelector<HTMLButtonElement>(`#${id}`)!.click();
    });
  };
  try {
    await act(() => render(h(SettingsView, {}), host));
    await click('settings-section-appearance');
    await click('settings-group-light');
    const slider = host.querySelector<HTMLElement>('[data-testid="settings-background-slider"]')!;
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 32));
    slider.setPointerCapture = vi.fn();
    const pointer = async (type: string, clientX: number, clientY: number) => {
      await act(() => {
        slider.dispatchEvent(
          new PointerEvent(type, {
            pointerType: 'touch',
            pointerId: 7,
            button: 0,
            isPrimary: true,
            clientX,
            clientY,
          })
        );
      });
    };
    await pointer('pointerdown', 20, 20);
    expect(slider.getAttribute('aria-valuenow')).toBe('25');
    await pointer('pointermove', 22, 45);
    await pointer('pointermove', 80, 60);
    await pointer('pointerup', 80, 60);
    expect(slider.getAttribute('aria-valuenow')).toBe('25');

    await pointer('pointerdown', 20, 20);
    await pointer('pointermove', 80, 22);
    expect(slider.getAttribute('aria-valuenow')).toBe('60');
    expect(loadReaderSettings().lightProfile.backgroundOpacity).toBe(0.25);
    await pointer('pointercancel', 80, 22);
    expect(slider.getAttribute('aria-valuenow')).toBe('25');
  } finally {
    render(null, host);
    host.remove();
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
    resetAllSettingsToDefaults();
  }
});

describe('SettingsView 2-column height balancing', () => {
  it('keeps General anchored top-left and greedily minimizes column height skew', () => {
    const balanced = balanceSettingsColumns(
      SETTINGS_CARD_IDS,
      {
        general: 320,
        typography: 640,
        themeProfiles: 520,
        device: 480,
        customAssets: 260,
        reader: 340,
      },
      'general',
      16
    );

    // Step-by-step trace with 16px gap:
    // general (320) -> left=320, right=0
    // typography (640): right=640 vs left=320 -> right=640
    // themeProfiles (520): left <= right -> left = 320+16+520 = 856
    // device (480): right < left -> right = 640+16+480 = 1136
    // customAssets (260): left < right -> left = 856+16+260 = 1132
    // reader (340): left <= right -> left = 1132+16+340 = 1488
    expect(balanced.left[0]).toBe('general');
    expect(balanced.left).toEqual(['general', 'themeProfiles', 'customAssets', 'reader']);
    expect(balanced.right).toEqual(['typography', 'device']);
    expect(Math.abs(balanced.leftHeight - balanced.rightHeight)).toBeLessThanOrEqual(360);
  });

  it('handles skewed or partial card heights deterministically', () => {
    const skewed = balanceSettingsColumns(
      SETTINGS_CARD_IDS,
      {
        general: 900,
        typography: 150,
        themeProfiles: 150,
        device: 150,
        customAssets: 150,
        reader: 150,
      },
      'general',
      16
    );
    expect(skewed.left).toEqual(['general']);
    expect(skewed.right).toEqual([
      'typography',
      'themeProfiles',
      'device',
      'customAssets',
      'reader',
    ]);
    expect(skewed.leftHeight).toBe(900);
    expect(skewed.rightHeight).toBe(5 * 150 + 4 * 16);
  });

  it('renders single-parent balanced columns on wide desktop and preserves input focus across height updates', async () => {
    const origInnerWidth = window.innerWidth;
    const origResizeObserver = globalThis.ResizeObserver;
    const observerState: { cb: (() => void) | null } = { cb: null };
    class MockResizeObserver {
      constructor(cb: () => void) {
        observerState.cb = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;

    const mockHeights: Record<string, number> = {
      general: 280,
      typography: 700,
      themeProfiles: 420,
      device: 500,
      customAssets: 220,
      reader: 300,
    };

    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      const cardId = (this as HTMLElement).dataset?.settingsCard;
      if (cardId && cardId in mockHeights) {
        const hPx = mockHeights[cardId];
        return {
          width: 500,
          height: hPx,
          top: 0,
          left: 0,
          right: 500,
          bottom: hPx,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetRect.call(this);
    };

    try {
      render(h(SettingsView, {}), host);
      await new Promise((r) => setTimeout(r, 20));

      const view = host.querySelector('[data-testid="settings-view"]') as HTMLElement;
      expect(view.classList.contains('settings-columns-balanced')).toBe(true);
      expect(
        host.querySelector('[data-testid="general-section"]')?.getAttribute('data-settings-col')
      ).toBe('left');

      // Focus an input inside Typography card, mutate card height so Typography switches balanced column,
      // and verify it stays mounted in place with focus intact
      const typographyColBefore = host
        .querySelector('[data-testid="typography-section"]')
        ?.getAttribute('data-settings-col');
      expect(typographyColBefore).toBe('right');
      const autoWidthCb = host.querySelector(
        '[data-testid="desktop-width-auto-checkbox"]'
      ) as HTMLInputElement;
      autoWidthCb.focus();
      expect(document.activeElement).toBe(autoWidthCb);

      mockHeights.themeProfiles = 50;
      mockHeights.typography = 120;
      mockHeights.device = 600;
      observerState.cb?.();
      await new Promise((r) => setTimeout(r, 20));

      expect(document.activeElement).toBe(autoWidthCb);
      expect(host.querySelector('[data-testid="desktop-width-auto-checkbox"]')).toBe(autoWidthCb);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetRect;
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = origResizeObserver;
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
      render(null, host);
      host.remove();
    }
  });

  it('displays full unpacked non-tombstone progressIndex count and byte size in App & Service Data stats', async () => {
    const entries: ProgressIndexEntry[] = [];
    for (let i = 1; i <= 210; i++) {
      entries.push({
        bookId: `bk_${i}`,
        contentHash: `hash_${i}`,
        pathSuffix: `Folder/Book_${i}.fb2`,
        fileName: `Book_${i}.fb2`,
        p: (i % 95) + 1,
        t: 1_000_000 + i,
        title: `Synced Novel ${i}`,
        author: `Author ${i}`,
      });
    }
    // Include one older tombstoned entry that should be excluded from the count
    entries.push({
      bookId: 'bk_deleted',
      contentHash: 'hash_del',
      pathSuffix: 'Deleted.fb2',
      fileName: 'Deleted.fb2',
      p: 10,
      t: 500,
    });
    await putPersistedTombstones({ bk_deleted: 1000 });
    await putPersistedProgressIndex(entries);
    await putCoverThumbnail({
      bookId: 'bk_1',
      blob: new Blob([new Uint8Array(1024)], { type: 'image/webp' }),
      mimeType: 'image/webp',
      width: 120,
      height: 180,
      updatedAt: 1_000_000,
    });
    await putCoverThumbnail({
      bookId: 'bk_2',
      blob: new Blob([new Uint8Array(1024)], { type: 'image/webp' }),
      mimeType: 'image/webp',
      width: 120,
      height: 180,
      updatedAt: 1_000_000,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      render(h(SettingsView, {}), host);
      await vi.waitFor(() => {
        const progressEl = host.querySelector('[data-testid="service-data-progress"]');
        expect(progressEl?.textContent).toContain('210 book(s)');
        // Unpacked JSON for 211 entries is ~35+ KB (must not be 0 B!)
        expect(progressEl?.textContent).not.toContain('(0 B)');
        expect(progressEl?.textContent).toMatch(/\d+(\.\d+)?\s*(KB|MB)/);
        const thumbsEl = host.querySelector('[data-testid="service-data-thumbnails"]');
        expect(thumbsEl?.textContent).toBe('Cover thumbnails: 2 (2.0 KB)');
      });
    } finally {
      render(null, host);
      host.remove();
    }
  });
});
