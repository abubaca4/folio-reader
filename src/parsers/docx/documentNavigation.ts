import type { TocItem } from '@/types/book';
import type { Bookmark } from './documentTypes';

interface TocEntry {
  level: number;
  item: TocItem;
}

export function bookmarkId(bookmark: Bookmark): string {
  return `docx-bookmark-${bookmark.index}`;
}

function buildToc(entries: TocEntry[]): TocItem[] {
  const roots: TocItem[] = [];
  const parents: TocEntry[] = [];
  for (const entry of entries) {
    while (parents.length && parents.at(-1)!.level >= entry.level) parents.pop();
    const parent = parents.at(-1);
    (parent?.item.children ?? roots).push(entry.item);
    parents.push(entry);
  }
  return roots;
}

export class DocumentNavigation {
  private readonly bookmarks = new Map<string, Bookmark>();
  private readonly bookmarkLookup: Bookmark[] = [];
  private readonly headingEntries: TocEntry[] = [];
  private readonly fieldTocEntries: { bookmark: Bookmark; level: number; title: string }[] = [];

  getBookmark(name: string): Bookmark {
    let bookmark = this.bookmarks.get(name);
    if (!bookmark) {
      bookmark = { index: this.bookmarkLookup.length };
      this.bookmarks.set(name, bookmark);
      this.bookmarkLookup.push(bookmark);
    }
    return bookmark;
  }

  addHeading(level: number, title: string, chapterIndex: number): void {
    this.headingEntries.push({
      level,
      item: { id: `docx-heading-${chapterIndex}`, title, chapterIndex, children: [] },
    });
  }

  addContentsEntry(bookmark: Bookmark, level: number, title: string): void {
    this.fieldTocEntries.push({ bookmark, level, title });
  }

  finish(): TocItem[] {
    const entries: TocEntry[] = [];
    const seen = new Set<number>();
    for (const { bookmark, level, title } of this.fieldTocEntries) {
      if (bookmark.chapterIndex === undefined || seen.has(bookmark.index)) continue;
      seen.add(bookmark.index);
      const id = bookmarkId(bookmark);
      entries.push({
        level,
        item: { id, title, chapterIndex: bookmark.chapterIndex, anchorId: id, children: [] },
      });
    }
    return buildToc(entries.length ? entries : this.headingEntries);
  }

  resolveLinks(html: string): string {
    return html.replace(/ data-docx-target="(\d+)"/g, (_, index: string) => {
      const bookmark = this.bookmarkLookup[Number(index)];
      return bookmark?.chapterIndex === undefined
        ? ''
        : ` href="#${bookmarkId(bookmark)}" data-docx-chapter="${bookmark.chapterIndex}"`;
    });
  }
}
