import 'fake-indexeddb/auto';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import { ReaderView } from '@/components/reader/ReaderView';
import { parserVersion } from '@/parsers/core/parserVersion';
import { getDocumentScrollY } from '@/reader/scrollChrome';
import * as readerState from '@/reader/session/saveReaderState';
import {
  DEFAULT_READER_SETTINGS,
  deleteBookState,
  getBookState,
  putAssetsBatch,
  putBookMetadata,
  putChaptersBatch,
  saveReaderSettings,
} from '@/storage';
import type { BookMetadata, ChapterRecord, TocItem } from '@/types/book';
import * as parserQueries from '@/workers/parserQueries';
import sampleSizes from '../../../scripts/performance/sampleSizes.json';
import {
  reportEnabled,
  reportWorkload,
  startTiming,
  timingOnly,
  workloadSamples,
} from '../../utils/testTiming';

const VIEWPORT_WIDTH = 500;
const VIEWPORT_HEIGHT = 400;
const COLUMN_STRIDE = VIEWPORT_WIDTH + 32;
const BLOCKS_PER_COLUMN = 4;
const BLOCK_CHARS = 200;
const BLOCK_HEIGHT = 104;
const PAGE_TURNS = 24;
const EVENTS_PER_FRAME = 8;
const repeats = workloadSamples(
  timingOnly ? sampleSizes.nodeReaderRepeats : sampleSizes.nodeQuickRepeats
);

const typical = { format: 'fb2', chapters: 32, blocks: 128, sourceBytes: 870_000 } as const;
const stress = { format: 'epub', chapters: 512, blocks: 192, sourceBytes: 21_000_000 } as const;
type Profile = { format: 'fb2' | 'epub'; chapters: number; blocks: number; sourceBytes: number };

function syntheticBook(profile: Profile) {
  const { format, chapters, blocks, sourceBytes } = profile;
  const chapterChars = blocks * BLOCK_CHARS;
  const book: BookMetadata = {
    pathHash: `synthetic-${format}`,
    fileName: `synthetic.${format}`,
    relativePath: `synthetic.${format}`,
    title: 'Synthetic Book',
    authors: [],
    genres: [],
    format,
    isPinned: false,
    addedAt: 1,
    lastOpenedAt: 1,
    chapterCount: chapters,
    chapterWeights: Array.from({ length: chapters }, () => chapterChars),
    chapterIds: Array.from({ length: chapters }, (_, index) => `chapter-${index}`),
    totalChars: chapters * chapterChars,
    fileSize: sourceBytes,
    parserVersion: parserVersion(format),
    toc: [],
  };
  const chapter = (chapterIndex: number): ChapterRecord => ({
    pathHash: book.pathHash,
    chapterIndex,
    chapterId: book.chapterIds![chapterIndex]!,
    title: `Chapter ${chapterIndex + 1}`,
    charCount: chapterChars,
    cumulativeCharOffset: chapterIndex * chapterChars,
    blockCount: blocks,
    html: Array.from({ length: blocks }, (_, index) => {
      const text =
        `Chapter ${chapterIndex + 1}, paragraph ${index + 1}. ` +
        'A reader paused by the window and watched the light change. '.repeat(4);
      return `<p data-block="${index}">${text.slice(0, BLOCK_CHARS)}</p>`;
    }).join(''),
  });
  return { book, chapter };
}

function sectionIndex(element: Element): number | undefined {
  const index = element.getAttribute('data-continuous-chapter');
  return index === null ? undefined : Number(index);
}

function columnOffset(columns: HTMLElement): number {
  return Number(columns.style.transform.match(/translate3d\((-?\d+)px/)?.[1] ?? 0);
}

// Happy DOM has no page layout. Supply only geometry. ReaderView still handles
// navigation, anchoring, window eviction, debounce and IndexedDB commits.
function installGeometry(
  rect: (element: HTMLElement) => DOMRect,
  occupiedHeight: (index: number) => number
) {
  const measurements = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      return rect(this);
    });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
    this: HTMLElement
  ) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    const index = sectionIndex(this);
    return index === undefined ? 0 : occupiedHeight(index);
  });
  vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(function (this: Range) {
    const block = this.startContainer.parentElement?.closest<HTMLElement>('[data-block]');
    return block?.getBoundingClientRect() ?? new DOMRect();
  });
  return measurements;
}

function mockGeometry(blocks: number) {
  const chapterHeight = blocks * BLOCK_HEIGHT;
  const columnsWidth = (blocks / BLOCKS_PER_COLUMN) * COLUMN_STRIDE - 32;
  const rect = (element: HTMLElement) => {
    const scrollY = getDocumentScrollY();
    const section = element.closest('[data-continuous-chapter]');
    const block = element.getAttribute('data-block');
    const columns = element.closest<HTMLElement>('.paginated-columns');
    if (section) {
      const top = sectionIndex(section)! * chapterHeight - scrollY;
      if (block !== null)
        return new DOMRect(0, top + Number(block) * BLOCK_HEIGHT, 500, BLOCK_HEIGHT);
      return new DOMRect(0, top, 500, chapterHeight);
    }
    if (columns && block !== null) {
      const index = Number(block);
      const left = columnOffset(columns) + Math.floor(index / BLOCKS_PER_COLUMN) * COLUMN_STRIDE;
      return new DOMRect(left, (index % BLOCKS_PER_COLUMN) * BLOCK_HEIGHT, 500, BLOCK_HEIGHT);
    }
    if (columns) return new DOMRect(columnOffset(columns), 0, columnsWidth, VIEWPORT_HEIGHT);
    if (element.classList.contains('continuous-scroll-viewport')) {
      return new DOMRect(0, -scrollY, VIEWPORT_WIDTH, chapterHeight);
    }
    return new DOMRect(0, 0, VIEWPORT_WIDTH, VIEWPORT_HEIGHT);
  };
  return installGeometry(rect, () => chapterHeight);
}

async function openReader(
  host: HTMLElement,
  book: BookMetadata,
  sample: number,
  readingMode: 'paginated' | 'continuous-scroll',
  drainFrames?: () => void
) {
  if (reportEnabled) await deleteBookState(book.pathHash);
  saveReaderSettings({
    ...DEFAULT_READER_SETTINGS,
    readingMode,
    pageTurnAnimation: 'none',
  });
  await putBookMetadata(book);
  const elapsed = startTiming(sample);
  await act(() =>
    render(
      h(ReaderView, {
        pathHash: book.pathHash,
        automaticResume: true,
        themeMode: 'light',
        onCycleTheme: () => {},
        isFullscreen: false,
        onFullscreenChange: () => {},
      }),
      host
    )
  );
  await vi.waitFor(
    async () => {
      if (drainFrames) await act(drainFrames);
      expect(host.querySelector('.reader-prose [data-block]')).not.toBeNull();
    },
    reportEnabled ? { interval: 2 } : undefined
  );
  return elapsed();
}

function dispatchScrollEvents(target: number) {
  const start = getDocumentScrollY();
  for (let event = 1; event <= EVENTS_PER_FRAME; event++) {
    const next = start + (target - start) * (event / EVENTS_PER_FRAME);
    document.documentElement.scrollTop = next;
    window.dispatchEvent(new Event('scroll'));
  }
}

function controlFrames() {
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });
  const drain = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(0);
  };
  return {
    drain,
    async scrollTo(top: number) {
      await act(() => {
        const alreadyScheduled = frames.size;
        dispatchScrollEvents(top);
        expect(frames.size - alreadyScheduled).toBe(1);
        drain();
      });
    },
  };
}

const illustratedChapters = [
  { title: 'The coast', blocks: 4 },
  { title: 'Survey notes', blocks: 22 },
  { title: 'The harbour', blocks: 58 },
  { title: 'A weather report', blocks: 8 },
  { title: 'Beyond the breakwater', blocks: 103 },
  { title: 'Departure', blocks: 17 },
  { title: 'The highlands', blocks: 5 },
  { title: 'The mountain route', blocks: 12 },
  { title: 'A day underground', blocks: 190 },
  { title: 'A brief interval', blocks: 3 },
  { title: 'Following the ridge', blocks: 44 },
  { title: 'The valley road', blocks: 74 },
];
const cavernTitle = 'Echo chamber';
const cavernChapter = 8;
const cavernBlock = 24;
const illustrations = [
  { id: 'shore-marker', chapter: 1, block: 5, width: 80, height: 240 },
  { id: 'route-diagram', chapter: 7, block: 6, width: 160, height: 128 },
  { id: 'cavern-panorama', chapter: 8, block: 3, width: 640, height: 200 },
  { id: 'limestone-pillar', chapter: 8, block: 17, width: 240, height: 560 },
  { id: 'trail-sign', chapter: 8, block: 49, width: 48, height: 72 },
  { id: 'ridge-map', chapter: 10, block: 4, width: 300, height: 220 },
  { id: 'ridge-profile', chapter: 10, block: 24, width: 720, height: 340 },
];

function chapterEntry(chapterIndex: number, children: TocItem[] = []): TocItem {
  const anchorId = `heading-${chapterIndex}`;
  return {
    id: anchorId,
    title: illustratedChapters[chapterIndex]!.title,
    chapterIndex,
    anchorId,
    children,
  };
}

function illustratedBook() {
  const book = syntheticBook({
    format: 'epub',
    chapters: illustratedChapters.length,
    blocks: 128,
    sourceBytes: 1_380_000,
  }).book;
  const chapterWeights = illustratedChapters.map(({ blocks }) => blocks * BLOCK_CHARS);
  Object.assign(book, {
    pathHash: 'synthetic-illustrated',
    fileName: 'illustrated.epub',
    relativePath: 'illustrated.epub',
    chapterWeights,
    totalChars: chapterWeights.reduce((total, weight) => total + weight, 0),
    toc: [
      chapterEntry(0, [
        chapterEntry(1, [chapterEntry(2), chapterEntry(3)]),
        chapterEntry(4, [chapterEntry(5)]),
      ]),
      chapterEntry(6, [
        chapterEntry(7, [
          chapterEntry(cavernChapter, [
            {
              id: 'echo-chamber',
              title: cavernTitle,
              chapterIndex: cavernChapter,
              anchorId: 'echo-chamber',
              children: [],
            },
          ]),
          chapterEntry(9),
        ]),
        chapterEntry(10, [chapterEntry(11)]),
      ]),
    ],
  } satisfies Partial<BookMetadata>);
  return {
    book,
    chapter(index: number): ChapterRecord {
      const { title, blocks } = illustratedChapters[index]!;
      return {
        pathHash: book.pathHash,
        chapterIndex: index,
        chapterId: book.chapterIds![index]!,
        title,
        html: Array.from({ length: blocks }, (_, block) => illustratedBlock(index, block)).join(''),
        charCount: chapterWeights[index]!,
        cumulativeCharOffset: chapterWeights
          .slice(0, index)
          .reduce((total, weight) => total + weight, 0),
        blockCount: blocks,
      };
    },
  };
}

function illustratedBlock(index: number, block: number): string {
  if (block === 0)
    return `<h2 data-block="0" id="heading-${index}">${illustratedChapters[index]!.title}</h2>`;
  if (index === cavernChapter && block === cavernBlock)
    return `<h3 data-block="${block}" id="echo-chamber">${cavernTitle}</h3>`;
  const illustration = illustrations.find(
    (image) => image.chapter === index && image.block === block
  );
  if (illustration)
    return `<img class="folio-book-image" data-block="${block}" data-asset="${illustration.id}" alt="${illustration.id.replaceAll('-', ' ')}">`;
  const text =
    `Field note ${index + 1}.${block}. ` +
    'The route followed an old road through the stone and into the clearing. '.repeat(3);
  return `<p data-block="${block}">${text.slice(0, BLOCK_CHARS)}</p>`;
}

async function storeIllustrations(pathHash: string) {
  await putAssetsBatch(
    illustrations.map(({ id, width, height }) => {
      const mimeType = 'image/svg+xml';
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="steelblue"/></svg>`;
      return { pathHash, assetId: id, mimeType, blob: new Blob([svg], { type: mimeType }) };
    })
  );
}

function illustratedGeometry() {
  const settledAssets = new Set<string>();
  const blockHeight = (index: number, block: number) => {
    const image = illustrations.find((item) => item.chapter === index && item.block === block);
    if (!image || !settledAssets.has(image.id)) return BLOCK_HEIGHT;
    return Math.round(image.height * Math.min(1, VIEWPORT_WIDTH / image.width));
  };
  const blockOffset = (index: number, block: number) => {
    let offset = 0;
    for (let cursor = 0; cursor < block; cursor++) offset += blockHeight(index, cursor);
    return offset;
  };
  const occupiedHeight = (index: number) => blockOffset(index, illustratedChapters[index]!.blocks);
  const pageY = (index: number, block: number) =>
    illustratedChapters
      .slice(0, index)
      .reduce((top, _, chapter) => top + occupiedHeight(chapter), 0) + blockOffset(index, block);
  const rect = (element: HTMLElement) => {
    const scrollY = getDocumentScrollY();
    const section = element.closest('[data-continuous-chapter]');
    if (section) {
      const index = sectionIndex(section)!;
      const block = element.getAttribute('data-block');
      const top = pageY(index, block === null ? 0 : Number(block)) - scrollY;
      const height = block === null ? occupiedHeight(index) : blockHeight(index, Number(block));
      return new DOMRect(0, top, VIEWPORT_WIDTH, height);
    }
    if (element.classList.contains('continuous-scroll-viewport'))
      return new DOMRect(0, -scrollY, VIEWPORT_WIDTH, VIEWPORT_HEIGHT);
    return new DOMRect(0, 0, VIEWPORT_WIDTH, VIEWPORT_HEIGHT);
  };
  return {
    measurements: installGeometry(rect, occupiedHeight),
    pageY,
    settle(image: HTMLImageElement) {
      settledAssets.add(image.dataset.asset!);
      image.dispatchEvent(new Event('load'));
    },
  };
}

function tocTitle(host: HTMLElement, title: string) {
  return [...host.querySelectorAll('.toc-item-title')]
    .find((element) => element.textContent === title)
    ?.closest<HTMLButtonElement>('.toc-item-btn');
}

async function expandIllustratedTarget(host: HTMLElement) {
  await act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }));
  });
  expect(host.querySelector('[data-testid="toc-panel"]')).not.toBeNull();
  for (const index of [6, 7, 8]) {
    expect(tocTitle(host, cavernTitle)).toBeUndefined();
    const button = tocTitle(host, illustratedChapters[index]!.title);
    const toggle = button?.closest('.toc-row')?.querySelector<HTMLButtonElement>('.toc-toggle-btn');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    await act(() => toggle!.click());
  }
  const button = tocTitle(host, cavernTitle);
  expect(button).toBeDefined();
  expect(button?.closest('.toc-node')?.parentElement?.closest('.toc-node')).not.toBeNull();
  await act(() => button!.click());
}

afterEach(() => {
  document.documentElement.scrollTop = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

it.for(repeats)('bounds sustained FB2 page turns and persistence %#', async (sample) => {
  const { book, chapter } = syntheticBook(typical);
  await putChaptersBatch(Array.from({ length: typical.chapters }, (_, index) => chapter(index)));
  const reads = mockGeometry(typical.blocks);
  const writes = vi.spyOn(readerState, 'saveReaderState');
  const host = document.body.appendChild(document.createElement('div'));
  try {
    const open = await openReader(host, book, sample, 'paginated');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const columns = host.querySelector<HTMLElement>('.paginated-columns')!;
    reads.mockClear();
    const elapsed = startTiming(sample);
    for (let turn = 1; turn <= PAGE_TURNS; turn++) {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        await vi.advanceTimersByTimeAsync(16);
      });
      expect(columnOffset(columns)).toBe(-turn * COLUMN_STRIDE);
      expect(host.querySelectorAll('.reader-prose [data-block]')).toHaveLength(typical.blocks);
    }
    const turn = elapsed();
    expect(writes).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(450);
    await vi.waitFor(async () => {
      expect((await getBookState(book.pathHash))?.anchor?.blockIndex).toBe(
        PAGE_TURNS * BLOCKS_PER_COLUMN
      );
    });
    reportWorkload('paginated', sample, {
      timings: { open, turn },
      turns: PAGE_TURNS,
      rectReads: reads.mock.calls.length,
      writes: writes.mock.calls.length,
    });
    expect(reads.mock.calls.length).toBeLessThanOrEqual(PAGE_TURNS * (typical.blocks + 16));
    expect(writes).toHaveBeenCalledTimes(1);
  } finally {
    await act(() => render(null, host));
    host.remove();
  }
});

it.for(repeats)('bounds chapter work during lazy EPUB scroll bursts %#', async (sample) => {
  const { book, chapter } = syntheticBook(stress);
  const loads = vi
    .spyOn(parserQueries, 'runWorkerChapter')
    .mockImplementation(async (_book, index) => chapter(index));
  const reads = mockGeometry(stress.blocks);
  const writes = vi.spyOn(readerState, 'saveReaderState');
  const listen = vi.spyOn(window, 'addEventListener');
  const frames = controlFrames();
  const host = document.body.appendChild(document.createElement('div'));
  try {
    const open = await openReader(host, book, sample, 'continuous-scroll', frames.drain);
    await vi.waitFor(
      async () => {
        await act(frames.drain);
        expect(host.querySelector('[data-continuous-chapter="1"]')).not.toBeNull();
        expect(listen).toHaveBeenCalledWith('scroll', expect.any(Function), { passive: true });
      },
      reportEnabled ? { interval: 2 } : undefined
    );
    await act(frames.drain);
    const height = stress.blocks * BLOCK_HEIGHT;
    const positions = [0, 1, 2, 3, 240].flatMap((index) =>
      [4, 12, 24].map((block) => ({ index, top: index * height + block * BLOCK_HEIGHT }))
    );
    reads.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const elapsed = startTiming(sample);
    for (const { top, index } of positions) {
      await frames.scrollTo(top);
      await vi.waitFor(
        () => {
          const mounted = [...host.querySelectorAll('[data-continuous-chapter]')].map(sectionIndex);
          expect(mounted, `scrollY ${getDocumentScrollY()} for target ${top}`).toContain(index);
          expect(host.querySelector('.continuous-chapter-loading')).toBeNull();
        },
        { interval: 2 }
      );
      expect(host.querySelectorAll('.continuous-chapter').length).toBeLessThanOrEqual(3);
      expect(host.querySelectorAll('.reader-prose [data-block]').length).toBeLessThanOrEqual(
        3 * stress.blocks
      );
    }
    const scroll = elapsed();
    expect(writes).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(450);
    await vi.waitFor(async () => {
      expect((await getBookState(book.pathHash))?.anchor?.chapterIndex).toBe(240);
    });
    reportWorkload('continuous', sample, {
      timings: { open, scroll },
      bursts: positions.length,
      events: positions.length * EVENTS_PER_FRAME,
      rectReads: reads.mock.calls.length,
      loads: loads.mock.calls.length,
      writes: writes.mock.calls.length,
    });
    expect(reads.mock.calls.length).toBeLessThanOrEqual(positions.length * 40);
    expect(loads.mock.calls.length).toBeLessThanOrEqual(12);
    expect(writes).toHaveBeenCalledTimes(1);
  } finally {
    await act(() => render(null, host));
    host.remove();
  }
});

it.for(repeats)('navigates uneven chapters of a nested illustrated EPUB %#', async (sample) => {
  const { book, chapter } = illustratedBook();
  await storeIllustrations(book.pathHash);
  const loads = vi
    .spyOn(parserQueries, 'runWorkerChapter')
    .mockImplementation(async (_book, index) => chapter(index));
  const writes = vi.spyOn(readerState, 'saveReaderState');
  const createUrl = vi.spyOn(URL, 'createObjectURL');
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL');
  const geometry = illustratedGeometry();
  const host = document.body.appendChild(document.createElement('div'));
  let peakChapters = 0;
  let peakImages = 0;
  let peakBlocks = 0;
  const observeWindow = () => {
    peakChapters = Math.max(peakChapters, host.querySelectorAll('.continuous-chapter').length);
    peakImages = Math.max(peakImages, host.querySelectorAll('img[data-asset]').length);
    peakBlocks = Math.max(peakBlocks, host.querySelectorAll('.reader-prose [data-block]').length);
  };
  const expectSaved = (chapterIndex: number, blockIndex: number) =>
    vi.waitFor(
      async () => {
        expect((await getBookState(book.pathHash))?.anchor).toMatchObject({
          chapterIndex,
          blockIndex,
        });
      },
      { interval: 2 }
    );
  try {
    const open = await openReader(host, book, sample, 'continuous-scroll');
    const frames = controlFrames();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const settleFrames = async (check: () => void) =>
      vi.waitFor(
        async () => {
          await act(frames.drain);
          check();
        },
        { interval: 2 }
      );
    const findImage = (id: string) => host.querySelector<HTMLImageElement>(`[data-asset="${id}"]`);
    await settleFrames(() => expect(findImage('shore-marker')?.src).toMatch(/^blob:/));
    const initialImageUrl = findImage('shore-marker')!.src;
    observeWindow();
    geometry.measurements.mockClear();
    const elapsed = startTiming(sample);

    await expandIllustratedTarget(host);
    await settleFrames(() => {
      const heading = host.querySelector('#echo-chamber');
      expect(heading?.tagName).toBe('H3');
      expect(heading?.textContent).toBe(cavernTitle);
      expect(getDocumentScrollY()).toBe(geometry.pageY(cavernChapter, cavernBlock));
      expect(revokeUrl).toHaveBeenCalledWith(initialImageUrl);
    });
    expect(host.querySelector('[data-testid="toc-panel"]')).toBeNull();
    observeWindow();

    const beforeImages = getDocumentScrollY();
    const before = ['cavern-panorama', 'route-diagram', 'limestone-pillar'];
    for (const id of [...before, 'trail-sign']) {
      await settleFrames(() => expect(findImage(id)?.src).toMatch(/^blob:/));
      const image = findImage(id)!;
      expect(image.alt).toBe(id.replaceAll('-', ' '));
      const previousY = getDocumentScrollY();
      await act(() => geometry.settle(image));
      await settleFrames(() =>
        expect(getDocumentScrollY()).toBe(geometry.pageY(cavernChapter, cavernBlock))
      );
      if (before.includes(id)) expect(getDocumentScrollY()).toBeGreaterThan(previousY);
      else expect(getDocumentScrollY()).toBe(previousY);
    }
    expect(getDocumentScrollY() - beforeImages).toBe(532);
    await vi.advanceTimersByTimeAsync(450);
    await expectSaved(cavernChapter, cavernBlock);
    expect(writes).toHaveBeenCalledTimes(1);

    for (const [index, block] of [
      [9, 1],
      [10, 5],
    ] as const) {
      const top = geometry.pageY(index, block);
      await frames.scrollTo(top);
      await settleFrames(() => {
        const paragraph = host.querySelector(
          `[data-continuous-chapter="${index}"] [data-block="${block}"]`
        );
        expect(paragraph?.getBoundingClientRect().top).toBe(0);
        expect(host.querySelector('[data-testid="reader-compact-header"]')?.textContent).toContain(
          illustratedChapters[index]!.title
        );
        expect(host.querySelector('.continuous-chapter-loading')).toBeNull();
      });
      observeWindow();
    }
    await vi.advanceTimersByTimeAsync(450);
    await expectSaved(10, 5);
    expect(host.querySelector('#echo-chamber')).toBeNull();
    expect(
      host.querySelector('[data-continuous-chapter="9"]')?.querySelectorAll('[data-block]')
    ).toHaveLength(3);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(peakChapters).toBeLessThanOrEqual(3);
    expect(peakImages).toBeLessThanOrEqual(5);
    expect(peakBlocks).toBeLessThanOrEqual(237);
    expect(loads.mock.calls.length).toBeLessThanOrEqual(10);
    expect(createUrl.mock.calls.length).toBeLessThanOrEqual(12);
    expect(geometry.measurements.mock.calls.length).toBeLessThanOrEqual(300);
    reportWorkload('illustrated', sample, {
      timings: { open, navigation: elapsed() },
      peakChapters,
      peakImages,
      peakBlocks,
      tocDepth: 4,
      lateImages: 4,
      rectReads: geometry.measurements.mock.calls.length,
      loads: loads.mock.calls.length,
      imageUrls: createUrl.mock.calls.length,
      writes: writes.mock.calls.length,
    });
  } finally {
    await act(() => render(null, host));
    host.remove();
  }
  expect(new Set(revokeUrl.mock.calls.map(([url]) => url))).toEqual(
    new Set(createUrl.mock.results.map(({ value }) => value))
  );
});
