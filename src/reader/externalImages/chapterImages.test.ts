import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SAMPLE_PNG } from '@/parsers/tests/sampleImage';
import {
  loadDeviceSettings,
  resetAllSettingsToDefaults,
  saveDeviceSettings,
} from '@/storage/settingsStore';
import { createExternalImageLoader } from './chapterImages';
import { fetchExternalRaster } from './rasterImage';

const imageUrl = 'https://images.example.test/photo.png';
const pngResponse = (bytes = SAMPLE_PNG) =>
  new Response(bytes, { headers: { 'content-type': 'image/png' } });

beforeEach(() => {
  resetAllSettingsToDefaults();
  saveDeviceSettings({ ...loadDeviceSettings(), loadExternalImages: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  resetAllSettingsToDefaults();
});

function markerSection(urls: string[], cachedMarkdown = false) {
  const section = document.body.appendChild(document.createElement('section'));
  for (const url of urls) {
    const marker = section.appendChild(document.createElement('span'));
    if (cachedMarkdown) marker.dataset.mdImage = url;
    else marker.dataset.externalImage = url;
    marker.textContent = 'Photo';
  }
  return section;
}

it('requires a new opt-in even when earlier Markdown-only consent is stored', () => {
  localStorage.setItem(
    'folio-reader-device-settings-v1',
    JSON.stringify({
      ...loadDeviceSettings(),
      loadExternalImages: undefined,
      loadMarkdownImages: true,
    })
  );
  const fetchImage = vi.fn();
  vi.stubGlobal('fetch', fetchImage);
  const section = markerSection([imageUrl]);
  const load = createExternalImageLoader();
  load?.(section, (_marker, reveal) => reveal());
  expect(load).toBeUndefined();
  expect(fetchImage).not.toHaveBeenCalled();
  expect(section.textContent).toBe('Photo');
});

it.each([false, true])(
  'displays safe images and preserves anchors (cached Markdown: %s)',
  async (cachedMarkdown) => {
    const section = markerSection(
      [
        imageUrl,
        'http://example.test/a',
        '//example.test/a',
        'https:/example.test/a',
        'https://name@host.test/b',
      ],
      cachedMarkdown
    );
    const marker = section.querySelector('span')!;
    marker.id = 'figure';
    marker.dataset.block = '2';
    const alt = marker.firstChild;
    const fetchImage = vi.fn(async () => pngResponse());
    vi.stubGlobal('fetch', fetchImage);
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-image');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(1);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(1);
    vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (
      this: HTMLImageElement
    ) {
      queueMicrotask(() => this.dispatchEvent(new Event('load')));
    });
    const cleanup = createExternalImageLoader()!(section, (_marker, reveal) => reveal());
    try {
      await vi.waitFor(() => expect(section.querySelector('img')?.alt).toBe('Photo'));
      expect(section.querySelector('#figure[data-block="2"]')).toBe(marker);
      expect(marker.querySelector('span[hidden]')?.firstChild).toBe(alt);
      expect(marker.textContent).toBe('Photo');
      expect(createUrl).toHaveBeenCalledOnce();
      expect(fetchImage).toHaveBeenCalledExactlyOnceWith(
        imageUrl,
        expect.objectContaining({
          cache: 'no-store',
          credentials: 'omit',
          mode: 'cors',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
        })
      );
    } finally {
      cleanup?.();
    }
    expect(revokeUrl).toHaveBeenCalledWith('blob:mock-image');
    expect(section.querySelector('img')).toBeNull();
    expect(marker.hidden).toBe(false);
    expect(marker.firstChild).toBe(alt);
  }
);

it('keeps visible alternative text when the image host is unavailable', async () => {
  const section = markerSection([imageUrl]);
  const fetchImage = vi.fn(async (_url: string, _options: RequestInit) => {
    throw new TypeError('Network unavailable');
  });
  vi.stubGlobal('fetch', fetchImage);
  const present = vi.fn();
  const cleanup = createExternalImageLoader()!(section, present);
  try {
    await vi.waitFor(() => expect(fetchImage.mock.calls[0]?.[1].signal?.aborted).toBe(true));
    expect(present).not.toHaveBeenCalled();
    expect(section.querySelector('span:not([hidden])')?.textContent).toBe('Photo');
  } finally {
    cleanup?.();
  }
});

it('skips requests for a chapter unmounted before the optional loader resolves', async () => {
  const section = markerSection([imageUrl]);
  const fetchImage = vi.fn();
  vi.stubGlobal('fetch', fetchImage);
  const present = vi.fn();
  createExternalImageLoader()!(section, present)?.();
  section.remove();
  await vi.dynamicImportSettled();
  expect(fetchImage).not.toHaveBeenCalled();
  expect(present).not.toHaveBeenCalled();
});

it('limits concurrent requests and mounted attempts, aborts timed out and evicted images', async () => {
  vi.useFakeTimers();
  const signals: AbortSignal[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, { signal }: RequestInit) => {
      signals.push(signal!);
      return new Promise<Response>((_, reject) => {
        signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    })
  );
  const first = markerSection(Array.from({ length: 6 }, (_, n) => imageUrl + n));
  const second = markerSection(Array.from({ length: 4 }, (_, n) => imageUrl + (n + 6)));
  const present = vi.fn();
  const load = createExternalImageLoader()!;
  const cleanupFirst = load(first, present);
  const cleanupSecond = load(second, present);
  await vi.waitFor(() => expect(signals).toHaveLength(2));
  await vi.advanceTimersByTimeAsync(8000);
  expect(signals).toHaveLength(4);
  expect(signals.slice(0, 2).every((signal) => signal.aborted)).toBe(true);
  await vi.advanceTimersByTimeAsync(16000);
  expect(signals).toHaveLength(8);
  cleanupFirst?.();
  cleanupSecond?.();
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  await vi.advanceTimersByTimeAsync(8000);
  expect(signals).toHaveLength(8);
  expect(present).not.toHaveBeenCalled();
  expect(document.querySelectorAll('span:not([hidden])')).toHaveLength(10);
});

it.each([
  ['oversized body', () => pngResponse(new Uint8Array(2 * 1024 * 1024 + 1))],
  ['corrupt data', () => pngResponse(new Uint8Array(33))],
  [
    'oversized dimensions',
    () => {
      const bytes = SAMPLE_PNG.slice();
      new DataView(bytes.buffer).setUint32(16, 5000);
      return pngResponse(bytes);
    },
  ],
  [
    'unsupported format',
    () => new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } }),
  ],
] as const)('rejects %s before handing data to the browser decoder', async (_label, respond) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => respond())
  );
  await expect(
    fetchExternalRaster(imageUrl, new AbortController().signal)
  ).resolves.toBeUndefined();
});
