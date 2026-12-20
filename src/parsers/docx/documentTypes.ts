export const CHAPTER_CHARS = 40 * 1024;
export const CHAPTER_HTML = 256 * 1024;
export const CHAPTER_BLOCKS = 250;
export const PARAGRAPH_CHARS = 16 * 1024;
export const TITLE_CHARS = 512;

export interface Bookmark {
  index: number;
  defined?: boolean;
  chapterIndex?: number;
}

export interface Block {
  html: string;
  charCount: number;
  bookmarks: Bookmark[];
}
