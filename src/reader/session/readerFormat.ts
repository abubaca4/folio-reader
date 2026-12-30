import type { BookMetadata } from '@/types/book';
import type { ReadingMode } from '@/types/reader';

export function getReadingMode(book: BookMetadata | null, sheet: boolean, preferred: ReadingMode) {
  if (book?.format === 'md') return 'continuous-scroll';
  return sheet ? 'paginated' : preferred;
}

export function hasNoSections(book: BookMetadata | null) {
  return (
    book?.format === 'txt' ||
    (!!book && !book.toc.length && ['doc', 'docx', 'rtf', 'md'].includes(book.format))
  );
}

export function interceptChapterFragment(book: BookMetadata | null, event: MouseEvent) {
  if (book?.format !== 'docx' && book?.format !== 'md' && book?.format !== 'fb3') return;
  if (!(event.target instanceof Element)) return;
  const attribute = `data-${book.format}-chapter`;
  const link = event.target.closest<HTMLAnchorElement>(`a[${attribute}]`);
  if (!link) return;
  event.preventDefault();
  event.stopPropagation();
  const index = Number(link.getAttribute(attribute));
  if (Number.isInteger(index) && index >= 0 && index < book.chapterCount) {
    return { index, id: link.hash.slice(1) };
  }
}

export function isReaderKeyTarget(event: KeyboardEvent) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return false;
  if (target.matches('input, textarea, select') || target.isContentEditable) return true;
  return (
    (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
    !!target.closest('.markdown-body :is(pre, .markdown-table, .markdown-diagram-scroll)')
  );
}
