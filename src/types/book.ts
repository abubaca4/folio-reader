import type { TextEncodingLabel } from '@/parsers/core/textEncodingLabels';

export type BookFormat =
  | 'fb2'
  | 'fb3'
  | 'epub'
  | 'txt'
  | 'md'
  | 'docx'
  | 'doc'
  | 'rtf'
  | 'pdf'
  | 'djvu';

export function isFixedPageFormat(format?: BookFormat): boolean {
  return format === 'pdf' || format === 'djvu';
}

export type ZipCodepage =
  | 'auto'
  | 'cp866'
  | Exclude<TextEncodingLabel, 'utf-16le' | 'utf-16be' | 'ibm866'>;

export interface TocItem {
  id: string;
  title: string;
  chapterIndex: number;
  anchorId?: string;
  children: TocItem[];
}

export interface BookMetadata {
  pathHash: string;
  relativePath: string;
  fileName: string;
  format: BookFormat;
  title: string;
  authors: string[];
  language?: string;
  year?: string;
  series?: string;
  seriesNumber?: string;
  genres: string[];
  annotation?: string;
  coverAssetId?: string;
  chapterCount: number;
  totalChars: number;
  fileSize: number;
  parserVersion?: number;
  /** Local publication token. Never part of the synced identity. */
  cacheGeneration?: string;
  isPinned: boolean;
  lastOpenedAt: number;
  /** Downloaded for offline use and never opened locally. */
  cachedWithoutReading?: boolean;
  addedAt: number;
  sourceId?: string;
  sourceUri?: string;
  contentHash?: string;
  providerHash?: string;
  syncBookId?: string;
  remoteEtag?: string;
  remoteRev?: string;
  remoteSize?: number;
  remoteMtime?: number;
  remoteLastModified?: number;
  opfsKey?: string;
  archiveInnerPath?: string;
  /** Local display name for a ZIP member whose saved path differs. */
  archiveDisplayPath?: string;
  zipCodepage?: ZipCodepage;
  textEncoding?: string;
  textEncodingUpdatedAt?: number;
  textEncodingFingerprint?: string;
  /** Read only when migrating cached DjVu v5 output. */
  djvuOutlineChecked?: boolean;
  epubOpfDir?: string;
  spineHrefs?: string[];
  chapterWeights?: number[];
  chapterIds?: string[];
  /** Zero-based starts of bounded groups of adjacent chapters in DOCX sheet view. */
  docxSheetStarts?: number[];
  /** Source paper dimensions and margins in twips, from the first valid DOCX section. */
  docxPage?: DocxPageGeometry;
  toc: TocItem[];
}

export interface DocxPageGeometry {
  width: number;
  height: number;
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ChapterRecord {
  pathHash: string;
  chapterIndex: number;
  chapterId: string;
  title: string;
  html: string;
  charCount: number;
  cumulativeCharOffset: number;
  blockCount: number;
}

export interface FootnoteRecord {
  pathHash: string;
  noteId: string;
  title?: string;
  html: string;
}

export interface AssetRecord {
  pathHash: string;
  assetId: string;
  mimeType: string;
  blob: Blob;
  data?: ArrayBuffer;
}

export interface ReadingAnchor {
  /** TXT positions can arrive independently of a newer decoder preference. */
  textEncoding?: string;
  textOffset?: number;
  chapterId: string;
  chapterIndex: number;
  blockIndex: number;
  charOffset: number;
  contextBefore: string;
  contextAfter: string;
  globalPercent: number;
  updatedAt: number;
}

export interface BookmarkItem {
  id: string;
  label: string;
  anchor: ReadingAnchor;
  createdAt: number;
}

export interface BookStateRecord {
  /** Local only. A received position may already refer to the pending edition. */
  positionContentHash?: string;
  pathHash: string;
  updatedAt: number;
  percent: number;
  anchor?: ReadingAnchor;
  bookmarks?: BookmarkItem[];
  bookmarkTombstones?: Record<string, number>;
  syncBookId?: string;
  perBookOverrides?: Record<string, unknown>;
}

export interface SyncQueueItem {
  id?: number;
  type: string;
  pathHash?: string;
  createdAt: number;
}
