import 'fake-indexeddb/auto';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReaderView } from '@/components/reader/ReaderView';
import { COLUMN_GAP } from '@/components/reader/documentLayout/ColumnViewport';
import { sheetTextHeight, sheetTextWidth } from '@/components/reader/documentLayout/sheetGeometry';
import { parserVersion } from '@/parsers/core/parserVersion';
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
const stride = sheetTextWidth + COLUMN_GAP;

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

function mockSheetGeometry() {
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.classList.contains('paginated-stage')) return new DOMRect(0, 0, 480, 560);
    const sheet = this.closest<HTMLElement>('.document-sheet');
    if (!sheet) return original.call(this);
    const scale = Number(sheet.style.getPropertyValue('zoom')) || 1;
    const shift =
      Number.parseFloat(
        sheet.querySelector<HTMLElement>('.paginated-columns')!.style.transform.slice(12)
      ) || 0;
    if (this.classList.contains('paginated-viewport'))
      return new DOMRect(20, 20, sheetTextWidth * scale, sheetTextHeight * scale);
    if (this.classList.contains('paginated-prose'))
      return new DOMRect(
        (20 + shift) * scale,
        20,
        (sheetTextWidth + 2 * stride) * scale,
        sheetTextHeight * scale
      );
    const blockIndex = Number(this.dataset.block ?? 0);
    const offset = blockIndex * stride;
    const stage = sheet.closest<HTMLElement>('.paginated-stage')!;
    const top = 20 + (blockIndex === 1 ? 820 * scale : 0) - stage.scrollTop;
    return new DOMRect(20 + (shift + offset) * scale, top, 100 * scale, 20 * scale);
  });
}

it('keeps stable sheet boundaries through fitting and zoom and returns to the configured scroll mode', async () => {
  await seed(copy);
  rememberDocumentLayout(copy, 'sheet');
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
  mockSheetGeometry();
  open(copy);
  const position = await visible('document-sheet-position');
  await vi.waitFor(() => expect(position.textContent).toBe('2 / 3'));
  expect(find('reader-chapter-content')?.querySelector('[hidden]')).toBeNull();
  expect(find('status-progress-btn')?.textContent).toMatch(/^50\.00%$/);
  await act(() => find('document-fit-width')!.click());
  await act(() => find('document-zoom-in')!.click());
  expect(position.textContent).toBe('2 / 3');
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
