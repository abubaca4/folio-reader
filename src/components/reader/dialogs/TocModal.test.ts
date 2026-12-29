import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getLanguagePreference, setLanguagePreference } from '@/i18n';
import { buildChapterMetrics } from '@/reader/chapterMetrics';
import type { BookmarkItem, BookMetadata } from '@/types/book';
import { TocModal } from './TocModal';

const book: BookMetadata = {
  pathHash: 'toc-search',
  relativePath: 'toc-search.epub',
  fileName: 'toc-search.epub',
  format: 'epub',
  title: 'Test book',
  authors: [],
  genres: [],
  chapterCount: 3,
  totalChars: 3000,
  fileSize: 3000,
  isPinned: false,
  lastOpenedAt: 0,
  addedAt: 0,
  toc: [
    { id: 'intro', title: 'Introduction', chapterIndex: 0, children: [] },
    {
      id: 'part',
      title: 'Первая часть',
      chapterIndex: 1,
      children: [
        { id: 'notes', title: 'Примечания', chapterIndex: 1, children: [] },
        {
          id: 'section',
          title: 'Первая глава',
          chapterIndex: 2,
          anchorId: 'section',
          children: [],
        },
      ],
    },
  ],
};

const bookmark: BookmarkItem = {
  id: 'saved',
  label: 'Saved passage',
  createdAt: 0,
  anchor: {
    chapterId: 'intro',
    chapterIndex: 0,
    blockIndex: 0,
    charOffset: 0,
    contextBefore: '',
    contextAfter: '',
    globalPercent: 0,
    updatedAt: 0,
  },
};

let host: HTMLDivElement;
let originalLanguage: ReturnType<typeof getLanguagePreference>;

beforeEach(async () => {
  originalLanguage = getLanguagePreference();
  await setLanguagePreference('en');
  host = document.createElement('div');
  document.body.append(host);
});

afterEach(async () => {
  act(() => render(null, host));
  host.remove();
  await setLanguagePreference(originalLanguage);
});

function mount() {
  const onSelectChapter = vi.fn();
  const onSelectBookmark = vi.fn();
  const onDeleteBookmark = vi.fn();
  const onClose = vi.fn();
  act(() => {
    render(
      h(TocModal, {
        book,
        metrics: buildChapterMetrics(book),
        currentChapterIndex: 0,
        bookmarks: [bookmark],
        onSelectChapter,
        onSelectBookmark,
        onDeleteBookmark,
        onClose,
      }),
      host
    );
  });
  return { onSelectChapter, onSelectBookmark, onDeleteBookmark, onClose };
}

function titles() {
  return Array.from(host.querySelectorAll('.toc-item-title'), (item) => item.textContent);
}

function search(query: string) {
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  act(() => {
    input.value = query;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
}

it('finds matching titles in collapsed branches and preserves chapter fragment navigation', () => {
  const { onSelectChapter, onClose } = mount();
  expect(titles()).toEqual(['Introduction', 'Первая часть']);

  search('  ПЕРВАЯ  ');
  expect(titles()).toEqual(['Первая часть', 'Первая глава']);
  expect(host.querySelector('[data-testid="toc-collapse-all-btn"]')).toBeNull();

  const result = host.querySelector<HTMLButtonElement>('.toc-list-nested .toc-item-btn')!;
  act(() => result.click());
  expect(onSelectChapter).toHaveBeenCalledWith(2, 'section');
  expect(onClose).toHaveBeenCalledOnce();
});

it('clears a search with no matches and restores the user’s expanded chapters', () => {
  mount();
  act(() => host.querySelector<HTMLButtonElement>('.toc-toggle-btn')!.click());

  const input = search('no matching title');
  expect(host.querySelector('[role="status"]')?.textContent).toBe('No chapters match the search.');

  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Clear chapter search"]')!.click());
  expect(input.value).toBe('');
  expect(document.activeElement).toBe(input);
  expect(titles()).toEqual(['Introduction', 'Первая часть', 'Примечания', 'Первая глава']);
  expect(host.querySelector('.toc-item-active .toc-item-title')?.textContent).toBe('Introduction');
});

it('keeps chapter search on the TOC tab and preserves bookmark actions', () => {
  const { onSelectBookmark, onDeleteBookmark, onClose } = mount();
  search('глава');
  act(() => host.querySelector<HTMLButtonElement>('[data-testid="toc-bookmarks-tab"]')!.click());

  expect(host.querySelector('input[type="search"]')).toBeNull();
  expect(titles()).toEqual(['Saved passage']);
  act(() => host.querySelector<HTMLButtonElement>('.bookmark-row [aria-label="Delete"]')!.click());
  expect(onDeleteBookmark).toHaveBeenCalledWith('saved');

  act(() => host.querySelector<HTMLButtonElement>('.bookmark-row .toc-item-btn')!.click());
  expect(onSelectBookmark).toHaveBeenCalledWith(bookmark);
  expect(onClose).toHaveBeenCalledOnce();

  act(() => host.querySelector<HTMLButtonElement>('[role="tab"]')!.click());
  expect(host.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe('глава');
  expect(titles()).toEqual(['Первая часть', 'Первая глава']);
});
