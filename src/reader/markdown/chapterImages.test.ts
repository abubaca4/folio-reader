import { afterEach, expect, it, vi } from 'vitest';
import { SAMPLE_PNG } from '@/parsers/tests/sampleImage';
import { createMarkdownImageLoader } from './chapterImages';
import { fetchMarkdownRaster } from './rasterImage';

const imageUrl = 'https://images.example.test/photo.png';
const pngResponse = (bytes = SAMPLE_PNG) =>
  new Response(bytes, { headers: { 'content-type': 'image/png' } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function markerSection(urls: string[]) {
  const section = document.body.appendChild(document.createElement('section'));
  for (const url of urls) {
    const marker = section.appendChild(document.createElement('span'));
    marker.dataset.mdImage = url;
    marker.textContent = 'Photo';
  }
  return section;
}

it('fetches only approved URLs and displays a blob while preserving the original text node', async () => {
  const section = markerSection([imageUrl, 'http://example.test/a', 'https://name@host.test/b']);
  const marker = section.querySelector('span')!;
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
  const cleanup = createMarkdownImageLoader()(section, (_marker, reveal) => reveal());
  try {
    await vi.waitFor(() => expect(section.querySelector('img')?.alt).toBe('Photo'));
    expect(marker.hidden).toBe(true);
    expect(marker.firstChild).toBe(alt);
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
    cleanup();
  }
  expect(revokeUrl).toHaveBeenCalledWith('blob:mock-image');
  expect(section.querySelector('img')).toBeNull();
  expect(marker.hidden).toBe(false);
  expect(marker.firstChild).toBe(alt);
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
  const section = markerSection(Array.from({ length: 10 }, (_, n) => imageUrl + n));
  const present = vi.fn();
  const cleanup = createMarkdownImageLoader()(section, present);
  expect(signals).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(8000);
  expect(signals).toHaveLength(4);
  expect(signals.slice(0, 2).every((signal) => signal.aborted)).toBe(true);
  await vi.advanceTimersByTimeAsync(16000);
  expect(signals).toHaveLength(8);
  cleanup();
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  await vi.advanceTimersByTimeAsync(8000);
  expect(signals).toHaveLength(8);
  expect(present).not.toHaveBeenCalled();
  expect(section.querySelectorAll('span:not([hidden])')).toHaveLength(10);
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
    fetchMarkdownRaster(imageUrl, new AbortController().signal)
  ).resolves.toBeUndefined();
});
