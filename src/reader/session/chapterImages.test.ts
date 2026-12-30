// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getLanguagePreference, setLanguagePreference } from '@/i18n';
import * as db from '@/storage/db';
import {
  loadDeviceSettings,
  resetAllSettingsToDefaults,
  saveDeviceSettings,
} from '@/storage/settingsStore';
import { buildAnchorFromBlock, measureAnchorRect, resolveAnchorInContainer } from '../anchor';
import { hydrateChapterImages } from '../chapterLoader';

const mimeType = 'image/png';
const blob = new Blob([], { type: mimeType });
const asset = { pathHash: 'book', assetId: 'art.png', blob, mimeType };
const url = 'blob:folio-reader-test';
const preference = getLanguagePreference();

beforeEach(async () => {
  resetAllSettingsToDefaults();
  await setLanguagePreference('en');
  vi.spyOn(URL, 'createObjectURL').mockReturnValue(url);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetAllSettingsToDefaults();
  await setLanguagePreference(preference);
});

function imageChapter() {
  const prose = document.createElement('div');
  prose.className = 'reader-prose';
  prose.innerHTML =
    '<p data-block="1">Before</p><img data-asset="art.png" data-block="2" id="figure" alt="Trees">' +
    '<p data-block="3">After</p>';
  return { prose, img: prose.querySelector('img')!, settled: vi.fn() };
}

it('marks missing images in the active locale without modifying text or position markers', async () => {
  await setLanguagePreference('ru');
  vi.spyOn(db, 'getAsset').mockResolvedValue(undefined);
  const { prose, img, settled } = imageChapter();
  const cleanup = hydrateChapterImages(prose, 'book', settled);
  try {
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    const placeholder = prose.querySelector('[data-image-placeholder]');
    expect(placeholder?.getAttribute('aria-label')).toBe('Изображение недоступно: Trees');
    expect(placeholder?.getAttribute('role')).toBe('img');
    expect(prose.querySelector('#figure[data-block="2"]')).toBe(img);
    expect(prose.textContent).toBe('BeforeAfter');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
  expect(prose.querySelector('[data-image-placeholder]')).toBeNull();
  expect(img.hasAttribute('aria-hidden')).toBe(false);
  expect(img.hasAttribute('data-broken-image')).toBe(false);
});

it.each(['show', 'skip'] as const)(
  'handles a browser image error with %s and frees its URL',
  async (brokenImages) => {
    saveDeviceSettings({ ...loadDeviceSettings(), brokenImages });
    vi.spyOn(db, 'getAsset').mockResolvedValue(asset);
    const { prose, img, settled } = imageChapter();
    const cleanup = hydrateChapterImages(prose, 'book', settled);
    try {
      await vi.waitFor(() => expect(img.getAttribute('src')).toBe(url));
      img.dispatchEvent(new Event('error'));
      expect(settled).toHaveBeenCalledOnce();
      expect(img.dataset.brokenImage).toBe(brokenImages);
      expect(img.getAttribute('aria-hidden')).toBe('true');
      expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
      expect(Boolean(prose.querySelector('[data-image-placeholder]'))).toBe(
        brokenImages === 'show'
      );
    } finally {
      cleanup();
    }
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    expect(img.hasAttribute('src')).toBe(false);
  }
);

it('silently skips an unavailable asset when its storage read fails', async () => {
  saveDeviceSettings({ ...loadDeviceSettings(), brokenImages: 'skip' });
  vi.spyOn(db, 'getAsset').mockRejectedValue(new Error('Storage closed'));
  const { prose, img, settled } = imageChapter();
  const cleanup = hydrateChapterImages(prose, 'book', settled);
  try {
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(img.dataset.brokenImage).toBe('skip');
    expect(prose.querySelector('[data-image-placeholder]')).toBeNull();
  } finally {
    cleanup();
  }
});

it.each(['show', 'skip'] as const)(
  'restores a standalone image anchor after %s settlement',
  async (brokenImages) => {
    saveDeviceSettings({ ...loadDeviceSettings(), brokenImages });
    vi.spyOn(db, 'getAsset').mockResolvedValue(undefined);
    const { prose, img, settled } = imageChapter();
    const anchor = buildAnchorFromBlock({ chapterId: 'chapter', chapterIndex: 0 }, img, 0, 60);
    const style = document.createElement('style');
    style.textContent = readFileSync(resolve(__dirname, '../../styles/readerImages.css'), 'utf8');
    document.head.append(style);
    document.body.append(prose);
    const expectedColumnLeft = 648;
    // Happy DOM applies CSS but has no layout engine. Project the retained marker onto a later column.
    vi.spyOn(img, 'getBoundingClientRect').mockImplementation(() => {
      const { display, width, height } = getComputedStyle(img);
      return display === 'none'
        ? new DOMRect()
        : new DOMRect(expectedColumnLeft, 0, Number.parseFloat(width), Number.parseFloat(height));
    });
    const cleanup = hydrateChapterImages(prose, 'book', settled);
    try {
      await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
      const resolved = resolveAnchorInContainer(prose, anchor);
      expect(resolved).toMatchObject({ blockEl: img, blockIndex: 2, matchQuality: 'exact' });
      expect(measureAnchorRect(resolved)).toMatchObject({ left: expectedColumnLeft, height: 0 });
    } finally {
      cleanup();
      prose.remove();
      style.remove();
    }
  }
);

it('reserves a cover page only after the external FB2 cover is revealed', () => {
  const prose = document.createElement('div');
  prose.className = 'reader-prose paginated-prose';
  prose.innerHTML =
    '<div class="fb2-front-cover"><span data-external-image="https://example.test/cover.png"></span></div>' +
    '<div class="fb2-front-cover"><span data-external-image="https://example.test/cover.png">Trees</span></div>' +
    '<div class="fb2-front-cover"><span data-external-image="https://example.test/cover.png"><img data-external-image-loaded></span></div>';
  const style = document.createElement('style');
  style.textContent =
    readFileSync(resolve(__dirname, '../../styles/app/reader-prose.css'), 'utf8') +
    readFileSync(resolve(__dirname, '../../styles/readerImages.css'), 'utf8');
  document.head.append(style);
  document.body.append(prose);
  const [unavailable, fallback, loaded] = Array.from(prose.children);
  try {
    expect(getComputedStyle(unavailable!).height).toBe('auto');
    expect(getComputedStyle(unavailable!).margin).toBe('0px');
    expect(getComputedStyle(unavailable!).getPropertyValue('break-after')).toBe('auto');
    expect(getComputedStyle(fallback!).height).toBe('auto');
    expect(getComputedStyle(fallback!).getPropertyValue('break-after')).toBe('auto');
    expect(getComputedStyle(loaded!).height).toBe('500px');
    expect(getComputedStyle(loaded!).getPropertyValue('break-after')).toBe('column');
  } finally {
    prose.remove();
    style.remove();
  }
});

it('keeps a successful image until cleanup and ignores results from a disposed hydration', async () => {
  vi.spyOn(db, 'getAsset').mockResolvedValue(asset);
  const first = imageChapter();
  const second = imageChapter();
  hydrateChapterImages(first.prose, 'book', first.settled)();
  const cleanup = hydrateChapterImages(second.prose, 'book', second.settled);
  try {
    await vi.waitFor(() => expect(second.img.getAttribute('src')).toBe(url));
    second.img.dispatchEvent(new Event('load'));
    expect(second.settled).toHaveBeenCalledOnce();
    expect(first.settled).not.toHaveBeenCalled();
    expect(first.img.hasAttribute('src')).toBe(false);
    expect(URL.createObjectURL).toHaveBeenCalledExactlyOnceWith(blob);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
  second.img.dispatchEvent(new Event('error'));
  expect(second.settled).toHaveBeenCalledOnce();
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith(url);
  expect(second.img.hasAttribute('src')).toBe(false);
});
