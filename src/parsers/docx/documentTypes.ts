import type { SheetParagraphFormat, SheetTypography } from './docxLayout';
import type { ParagraphFormat } from './docxStyles';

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

export interface ParagraphSheetStyle {
  format: SheetParagraphFormat;
  typography: SheetTypography;
  alignment?: ParagraphFormat['alignment'];
}

export interface Paragraph extends ParagraphFormat {
  id?: string;
  styleId?: string;
  bookmarks: Bookmark[];
  parts: string[];
  charCount: number;
  htmlLength: number;
  linkMarkup?: string;
  continuation: boolean;
  title: string;
  tocTitle: string;
  tocAnchor?: Bookmark;
  tocTitleEnded: boolean;
  hasContent: boolean;
  sheetVisible: boolean;
  sheetSimple: boolean;
  sheetStyle?: ParagraphSheetStyle;
  markTypography: SheetTypography;
  pendingPageBreak?: number;
  inlineBreakBefore?: boolean;
  endsSection?: boolean;
}

export interface Block {
  html: string;
  charCount: number;
  bookmarks: Bookmark[];
  sheetBreakBefore?: boolean;
  sheetBreakOnly?: boolean;
  sheetSectionBefore?: number;
  sheetGap?: boolean;
}

export function renderSheetBlock({
  html,
  sheetBreakBefore,
  sheetBreakOnly,
  sheetSectionBefore,
}: Block): string {
  let attribute: string;
  if (sheetBreakOnly) attribute = 'data-docx-sheet-empty';
  else if (sheetBreakBefore) attribute = 'data-docx-sheet-before';
  else if (sheetSectionBefore !== undefined)
    attribute = `data-docx-section="${sheetSectionBefore}"`;
  else return html;
  const endOfTagName = html.search(/[ >]/);
  return `${html.slice(0, endOfTagName)} ${attribute}${html.slice(endOfTagName)}`;
}
