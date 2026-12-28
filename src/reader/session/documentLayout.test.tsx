import 'fake-indexeddb/auto';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReaderView } from '@/components/reader/ReaderView';
import { COLUMN_GAP } from '@/components/reader/documentLayout/ColumnViewport';
import { resolveSheetGeometry } from '@/components/reader/documentLayout/sheetGeometry';
import { parserVersion } from '@/parsers/core/parserVersion';
import { capturePaginatedAnchor } from '@/reader/anchor';
import {
  CacheManager,
  getBookState,
  loadReaderSettings,
  putBookMetadata,
  putBookState,
  putChaptersBatch,
  saveReaderSettings,
} from '@/storage';
import type { BookMetadata } from '@/types/book';
import { recallDocumentLayout, rememberDocumentLayout } from './documentLayout';

const chapterId = 'section';
const book: BookMetadata = {
  pathHash: 'layout-docx',
  relativePath: 'layout.docx',
  fileName: 'layout.docx',
  format: 'docx',
  parserVersion: parserVersion('docx'),
  title: 'Document layout sample',
  authors: [],
  genres: [],
  isPinned: false,
  addedAt: 1,
  lastOpenedAt: 10,
  chapterCount: 1,
  chapterIds: [chapterId],
  chapterWeights: [1800],
  totalChars: 1800,
  fileSize: 1024,
  toc: [],
};
const copy = { ...book, pathHash: 'layout-other-edition' };
const sourcePage = { width: 11906, height: 16838, left: 1701, right: 567, top: 1134, bottom: 1134 };

it('anchors a blank DOCX sheet to adjacent text', () => {
  const prose = document.createElement('div');
  prose.innerHTML = `<p data-block="1">Prior</p><div data-docx-gap-block></div>
    <p data-block="2" data-docx-sheet-empty></p><p data-block="3">Next</p>`;
  const gap = prose.querySelector('[data-docx-gap-block]')!;
  const viewport = new DOMRect(0, 0, 300, 400);
  vi.spyOn(gap, 'getClientRects').mockReturnValue([viewport] as unknown as DOMRectList);
  const chapter = { chapterId, chapterIndex: 0 };
  expect(capturePaginatedAnchor(prose, viewport, chapter, 50)).toMatchObject({
    blockIndex: 3,
    charOffset: 0,
    contextAfter: 'Next',
  });
  prose.lastElementChild?.remove();
  expect(capturePaginatedAnchor(prose, viewport, chapter, 100)).toMatchObject({
    blockIndex: 1,
    charOffset: 5,
    contextBefore: 'Prior',
  });
});

let host: HTMLDivElement;
let previousSettings: ReturnType<typeof loadReaderSettings>;
let previousUrl: string;

async function seed(edition: BookMetadata) {
  await putBookMetadata(edition);
  await putChaptersBatch([
    {
      pathHash: edition.pathHash,
      chapterIndex: 0,
      chapterId,
      title: 'Section',
      html: ['First sheet', 'Second sheet', 'Third sheet']
        .map((text, index) => `<p data-block="${index}">${text}</p>`)
        .join(''),
      charCount: 1800,
      cumulativeCharOffset: 0,
      blockCount: 3,
    },
  ]);
}

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  previousUrl = window.location.href;
  previousSettings = loadReaderSettings();
  saveReaderSettings({
    ...previousSettings,
    askDocumentLayout: true,
    readingMode: 'chapter-scroll',
  });
});

afterEach(async () => {
  await act(() => render(null, host));
  host.remove();
  document
    .querySelectorAll('dialog[open]')
    .forEach((dialog) => dialog.dispatchEvent(new Event('cancel', { cancelable: true })));
  window.history.replaceState(null, '', previousUrl);
  saveReaderSettings(previousSettings);
  vi.restoreAllMocks();
});

function open(edition: BookMetadata) {
  window.history.replaceState(null, '', `#/reader/${edition.pathHash}`);
  render(
    <ReaderView
      pathHash={edition.pathHash}
      themeMode="light"
      onCycleTheme={vi.fn()}
      isFullscreen={false}
      onFullscreenChange={vi.fn()}
    />,
    host
  );
}

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const visible = (testId: string) =>
  vi.waitFor(() => {
    const element = find(testId);
    expect(element).not.toBeNull();
    return element!;
  });

async function selectLayout(layout: 'book' | 'sheet') {
  const dialog = await visible('document-layout-dialog');
  await act(() => dialog.querySelector<HTMLInputElement>(`input[value="${layout}"]`)!.click());
  await act(() => find('document-layout-submit')!.click());
}

async function changeLayout(layout: 'book' | 'sheet') {
  await act(() => find('reader-menu-btn')!.click());
  await act(() => find('toggle-info-btn')!.click());
  await act(() => find('properties-document-layout')!.click());
  await selectLayout(layout);
}

it('records only a confirmed open, remembers its layout and uses book view when prompting is disabled', async () => {
  await seed(book);
  const touch = vi.spyOn(CacheManager.prototype, 'touchBookOpened');
  open(book);
  const dialog = await visible('document-layout-dialog');
  expect(touch).not.toHaveBeenCalled();
  await act(() => {
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  });
  await vi.waitFor(() => expect(window.location.hash).toBe('#/library'));
  expect(touch).not.toHaveBeenCalled();

  await act(() => render(null, host));
  open(book);
  await selectLayout('sheet');
  await visible('document-sheet');
  expect(touch).toHaveBeenCalledOnce();

  await act(() => render(null, host));
  open(book);
  await visible('document-sheet');
  expect(find('document-layout-dialog')).toBeNull();

  await act(() => render(null, host));
  saveReaderSettings({ ...loadReaderSettings(), askDocumentLayout: false });
  open(book);
  await visible('chapter-scroll-reader');
  expect(find('document-sheet')).toBeNull();
});

it('keeps a document layout choice scoped to the current edition at a path', () => {
  const first = { ...book, contentHash: 'first-edition' };
  const replacement = { ...first, contentHash: 'updated-edition' };
  rememberDocumentLayout(first, 'sheet');
  expect(recallDocumentLayout(replacement)).toBeUndefined();
  rememberDocumentLayout(replacement, 'book');
  expect(recallDocumentLayout(first)).toBe('sheet');
  expect(recallDocumentLayout(replacement)).toBe('book');
});

it('falls back to the default sheet when cached paper dimensions or margins are invalid', () => {
  const fallback = resolveSheetGeometry(undefined);
  expect(fallback).toMatchObject({ width: 794, height: 1123, pageWidth: 650, pageHeight: 979 });
  expect(resolveSheetGeometry({ ...sourcePage, width: NaN })).toEqual(fallback);
  expect(resolveSheetGeometry({ ...sourcePage, height: 50_000 })).toEqual(fallback);
  expect(resolveSheetGeometry({ ...sourcePage, top: -1 })).toEqual(fallback);
  expect(resolveSheetGeometry({ ...sourcePage, left: sourcePage.width })).toEqual(fallback);
});

function mockSheetGeometry(page?: BookMetadata['docxPage']) {
  const { pageWidth, pageHeight } = resolveSheetGeometry(page);
  const stride = pageWidth + COLUMN_GAP;
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.classList.contains('paginated-stage')) return new DOMRect(0, 0, 480, 560);
    const sheet = this.closest<HTMLElement>('.document-sheet');
    if (!sheet) return original.call(this);
    const paper = sheet.querySelector<HTMLElement>('.document-sheet-paper')!;
    const scale = Number.parseFloat(paper.style.transform.slice(6)) || 1;
    const shift =
      Number.parseFloat(
        sheet.querySelector<HTMLElement>('.paginated-columns')!.style.transform.slice(12)
      ) || 0;
    if (this.classList.contains('paginated-viewport'))
      return new DOMRect(20, 20, pageWidth * scale, pageHeight * scale);
    if (this.classList.contains('paginated-prose')) {
      const lastColumn = this.querySelector<HTMLElement>('[data-test-last-column]');
      return new DOMRect(
        (20 + shift) * scale,
        20,
        (pageWidth + Number(lastColumn?.dataset.testColumn ?? 2) * stride) * scale,
        pageHeight * scale
      );
    }
    const blockIndex = Number(this.dataset.block ?? 0);
    const offset = Number(this.dataset.testColumn ?? blockIndex) * stride;
    const stage = sheet.closest<HTMLElement>('.paginated-stage')!;
    const top =
      20 + Number(this.dataset.testTop ?? (blockIndex === 1 ? 820 : 0)) * scale - stage.scrollTop;
    return new DOMRect(20 + (shift + offset) * scale, top, 100 * scale, 20 * scale);
  });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
    this: HTMLElement
  ) {
    const rects = this.hasAttribute('data-docx-sheet-empty') ? [] : [this.getBoundingClientRect()];
    return rects as unknown as DOMRectList;
  });
}

it('keeps stable sheet boundaries through fitting and zoom and returns to the configured scroll mode', async () => {
  const edition = { ...copy, docxPage: sourcePage };
  await seed(edition);
  rememberDocumentLayout(edition, 'sheet');
  const anchor = {
    chapterId,
    chapterIndex: 0,
    blockIndex: 1,
    charOffset: 7,
    contextBefore: 'Second ',
    contextAfter: 'sheet',
    globalPercent: 50,
    updatedAt: 50,
  };
  await putBookState({
    pathHash: copy.pathHash,
    updatedAt: 50,
    percent: 50,
    anchor,
    bookmarks: [],
  });
  mockSheetGeometry(sourcePage);
  open(edition);
  const position = await visible('document-sheet-position');
  await vi.waitFor(() => expect(position.textContent).toBe('2 / 3'));
  const sheet = find('document-sheet')!;
  const paper = sheet.querySelector<HTMLElement>('.document-sheet-paper')!;
  expect(Number.parseFloat(paper.style.paddingLeft)).toBeCloseTo(113.4);
  expect(Number.parseFloat(paper.style.paddingRight)).toBeCloseTo(37.8);
  expect(Number.parseFloat(paper.style.paddingTop)).toBeCloseTo(75.6);
  expect(Number.parseFloat(paper.style.paddingBottom)).toBeCloseTo(75.6);
  const aspect = () => Number.parseFloat(sheet.style.width) / Number.parseFloat(sheet.style.height);
  expect(aspect()).toBeCloseTo(sourcePage.width / sourcePage.height);
  expect(find('reader-chapter-content')?.querySelector('[hidden]')).toBeNull();
  expect(find('status-progress-btn')?.textContent).toMatch(/^50\.00%$/);
  await act(() => find('document-fit-width')!.click());
  await act(() => find('document-zoom-in')!.click());
  expect(position.textContent).toBe('2 / 3');
  expect(aspect()).toBeCloseTo(sourcePage.width / sourcePage.height);
  expect(find('document-sheet')?.parentElement?.scrollTop).toBeGreaterThan(0);
  expect((await getBookState(copy.pathHash))?.anchor).toMatchObject(anchor);

  await act(() => find('document-next-page')!.click());
  await vi.waitFor(() => expect(position.textContent).toBe('3 / 3'));
  await act(() => find('reader-menu-btn')!.click());
  expect(find('reading-mode-select')).toBeNull();
  await act(() => find('toggle-info-btn')!.click());
  await act(() => find('properties-document-layout')!.click());
  await selectLayout('book');
  await visible('chapter-scroll-reader');
  expect(loadReaderSettings().readingMode).toBe('chapter-scroll');
});

it('keeps source chapter bookmarks and progress when headings flow across DOCX sheets', async () => {
  const chapterIds = ['intro', 'middle', 'conclusion'];
  const grouped: BookMetadata = {
    ...book,
    pathHash: 'layout-docx-grouped',
    chapterCount: chapterIds.length,
    chapterIds,
    chapterWeights: [600, 600, 600],
    docxSheetStarts: [0, 2],
    toc: chapterIds.map((id, chapterIndex) => ({
      id,
      title: id,
      chapterIndex,
      anchorId: id,
      children: [],
    })),
  };
  await putBookMetadata(grouped);
  const html = [
    '<h2 data-block="0" data-test-column="0" id="intro">Introduction</h2>' +
      '<p data-block="1" data-test-column="0" data-test-top="40"><a href="#middle" data-docx-chapter="1">Go to details</a></p>',
    '<h2 data-block="0" data-test-column="0" data-test-top="70" id="middle">Details</h2>' +
      '<p data-block="1" data-test-column="1" data-test-top="0" data-test-last-column>More details</p>' +
      '<p data-block="2" data-docx-sheet-empty></p>',
    '<h2 data-block="0" data-test-column="0" data-test-last-column id="conclusion">Conclusion</h2>',
  ];
  await putChaptersBatch(
    chapterIds.map((id, chapterIndex) => ({
      pathHash: grouped.pathHash,
      chapterIndex,
      chapterId: id,
      title: id,
      html: html[chapterIndex]!,
      charCount: 600,
      cumulativeCharOffset: 600 * chapterIndex,
      blockCount: [2, 3, 1][chapterIndex]!,
    }))
  );
  rememberDocumentLayout(grouped, 'sheet');
  mockSheetGeometry();
  open(grouped);
  const expectPosition = (text: string) =>
    vi.waitFor(() => expect(find('document-sheet-position')?.textContent).toBe(text));
  const expectProgress = (text: string) =>
    vi.waitFor(() => expect(find('status-progress-btn')?.textContent).toBe(text));
  const click = async (testId: string) => {
    const button = await visible(testId);
    await act(() => button.click());
  };

  await expectPosition('1 / 2');
  const prose = find('reader-chapter-content')!;
  expect(Array.from(prose.children, (element) => element.getAttribute('data-block'))).toEqual([
    '0',
    '1',
    '2',
    '3',
    '4',
  ]);
  await act(() => prose.querySelector('a')!.click());
  await expectPosition('1 / 2');
  await expectProgress('33.33%');
  await click('reader-bookmark-btn');
  await vi.waitFor(async () => {
    const saved = await getBookState(grouped.pathHash);
    const anchor = { chapterIndex: 1, chapterId: 'middle', blockIndex: 0, charOffset: 0 };
    expect(saved?.anchor).toMatchObject(anchor);
    expect(saved?.bookmarks).toMatchObject([{ label: 'middle', anchor }]);
  });

  await click('document-next-page');
  await expectPosition('2 / 2');
  await click('document-next-page');
  await expectPosition('1 / 1');
  expect(find('reader-chapter-content')?.textContent).toBe('Conclusion');
  await click('document-prev-page');
  await expectPosition('2 / 2');
  await vi.waitFor(async () => {
    expect((await getBookState(grouped.pathHash))?.anchor).toMatchObject({
      chapterId: 'middle',
      chapterIndex: 1,
      blockIndex: 1,
    });
  });

  await click('toggle-toc-btn');
  await act(() =>
    find('toc-panel')!.querySelectorAll<HTMLButtonElement>('.toc-item-btn')[1]!.click()
  );
  await expectProgress('33.33%');
  await click('toggle-toc-btn');
  await click('toc-bookmarks-tab');
  await act(() => find('toc-panel')!.querySelector<HTMLButtonElement>('.toc-item-btn')!.click());
  await expectPosition('1 / 2');
  await changeLayout('book');
  await visible('chapter-scroll-reader');
  expect(find('reader-chapter-content')?.textContent).toBe('DetailsMore details');
  expect(find('reader-chapter-content')?.querySelector('#middle')?.getAttribute('data-block')).toBe(
    '0'
  );
  await changeLayout('sheet');
  await expectPosition('1 / 2');
  await expectProgress('33.33%');

  await click('status-progress-btn');
  const percent = (await visible('jump-percent-input')) as HTMLInputElement;
  await act(() => {
    percent.value = '66.66';
    percent.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(() => {
    percent.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(find('jump-modal')).toBeNull();
  await expectPosition('2 / 2');
  await vi.waitFor(async () => {
    expect((await getBookState(grouped.pathHash))?.anchor).toMatchObject({
      chapterId: 'middle',
      blockIndex: 1,
      charOffset: 'More details'.length,
    });
  });
});
