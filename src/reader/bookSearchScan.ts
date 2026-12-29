import { SaxesParser } from 'saxes';
import type { LocalFileStore } from '@/platform/types';
import { getChapter } from '@/storage/db';
import type { BookMetadata, ChapterRecord } from '@/types/book';
import type { SearchMatch } from '@/types/reader';
import { type BookChapterMetrics, computeGlobalPercent } from './chapterMetrics';

export interface SearchBookOptions {
  book: BookMetadata;
  metrics: BookChapterMetrics;
  query: string;
  fromBeginning: boolean;
  currentChapterIndex: number;
  maxResults?: number;
  signal?: AbortSignal;
  onProgress?: (scannedChapters: number, totalChapters: number) => void;
}

function extractBlocksFromHtml(html: string): Array<{ blockIndex: number; text: string }> {
  // Read the parser-generated IR, not the source book. Match textContent offsets:
  // decode entities, retain whitespace, and do not insert spaces around inline tags.
  const blocks: Array<{ blockIndex: number; text: string }> = [];
  let active: (typeof blocks)[number] | undefined;
  let depth = 0;
  let blockDepth = 0;
  let unmarked = '';
  const parser = new SaxesParser({ fragment: true, position: false });
  parser.on('error', () => {
    /* Tolerate mismatched inline tags in older cached IR. */
  });
  parser.on('opentag', ({ attributes }) => {
    depth++;
    if (attributes['data-block'] !== undefined) {
      active = { blockIndex: Number(attributes['data-block']), text: '' };
      blockDepth = depth;
      blocks.push(active);
    }
  });
  parser.on('text', (text) => {
    if (active) active.text += text;
    else if (!blocks.length) unmarked += text;
  });
  parser.on('closetag', () => {
    if (depth-- === blockDepth) active = undefined;
  });
  parser.write(html).close();
  return blocks.length ? blocks : [{ blockIndex: 0, text: unmarked }];
}

function lowercaseOffsets(text: string, foldedLength: number): Uint32Array | undefined {
  if (foldedLength === text.length) return;
  const offsets = new Uint32Array(foldedLength);
  let original = 0;
  let folded = 0;
  for (const char of text) {
    const width = char.toLowerCase().length;
    for (let i = 0; i < width; i++) {
      offsets[folded++] = original + Math.min(i, char.length - 1);
    }
    original += char.length;
  }
  return offsets;
}

async function scanEpub(
  options: SearchBookOptions,
  lowerQuery: string,
  startIndex: number,
  maxResults: number,
  fileStore?: LocalFileStore
): Promise<SearchMatch[]> {
  const { book, metrics, onProgress, signal } = options;
  const { scanEpubChaptersForSearch } = await import('@/parsers/epub/search');
  const results: SearchMatch[] = [];
  let scanned = 0;
  await scanEpubChaptersForSearch(
    book,
    startIndex,
    (chapter) => {
      results.push(
        ...searchChapterRecord(chapter, lowerQuery, metrics, maxResults - results.length)
      );
      onProgress?.(++scanned, book.chapterCount);
      return results.length < maxResults;
    },
    signal,
    fileStore
  );
  return results;
}

function searchChapterRecord(
  chapter: ChapterRecord,
  lowerQuery: string,
  metrics: BookChapterMetrics,
  remainingLimit: number,
  followingText?: string
): SearchMatch[] {
  if (!lowerQuery || remainingLimit <= 0) return [];
  const matches: SearchMatch[] = [];
  const blocks = extractBlocksFromHtml(chapter.html);
  const queryLen = lowerQuery.length;

  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b]!;
    // TXT has one block per segment. Overlap makes the original text searchable
    // across parser boundaries while each match belongs to its starting block.
    const text = block.text + (followingText ?? '');
    const lowerText = text.toLowerCase();
    const offsets =
      followingText === undefined ? undefined : lowercaseOffsets(text, lowerText.length);
    let searchFrom = 0;

    while (searchFrom <= lowerText.length - queryLen) {
      const foldedIdx = lowerText.indexOf(lowerQuery, searchFrom);
      if (foldedIdx < 0) break;
      const idx = offsets?.[foldedIdx] ?? foldedIdx;
      if (idx >= block.text.length) break;
      const foldedEnd = foldedIdx + queryLen;
      const end = (offsets?.[foldedEnd - 1] ?? foldedEnd - 1) + 1;

      const contextBefore = block.text.slice(Math.max(0, idx - 20), idx);
      const matchText = text.slice(idx, end);
      const contextAfter = block.text.slice(idx, Math.min(block.text.length, idx + 20));
      const snippet = matchSnippet(text, idx, end);

      const chFrac = chapterMatchFraction(chapter, b, blocks.length, idx, followingText);
      const globalPercent = computeGlobalPercent(metrics, chapter.chapterIndex, chFrac);

      matches.push({
        id: `${chapter.chapterIndex}-${block.blockIndex}-${idx}`,
        chapterIndex: chapter.chapterIndex,
        chapterTitle: chapter.title,
        blockIndex: block.blockIndex,
        charOffset: idx,
        contextBefore,
        matchText,
        contextAfter,
        snippet,
        globalPercent,
      });

      if (matches.length >= remainingLimit) {
        return matches;
      }
      searchFrom = nextSearchOffset(foldedEnd, idx, offsets);
    }
  }

  return matches;
}

function nextSearchOffset(foldedEnd: number, idx: number, offsets: Uint32Array | undefined) {
  while (offsets?.[foldedEnd] === idx) foldedEnd++;
  return foldedEnd;
}

function chapterMatchFraction(
  chapter: ChapterRecord,
  blockPosition: number,
  blockCount: number,
  offset: number,
  followingText?: string
): number {
  if (followingText !== undefined) return offset / Math.max(1, chapter.charCount);
  return blockCount <= 1 ? 0 : blockPosition / (blockCount - 1);
}

function matchSnippet(text: string, idx: number, end: number): string {
  const snippetStart = Math.max(0, idx - 36);
  const snippetEnd = Math.min(text.length, end + 48);
  const prefix = snippetStart > 0 ? '…' : '';
  const suffix = snippetEnd < text.length ? '…' : '';
  return `${prefix}${text.slice(snippetStart, snippetEnd).trim()}${suffix}`;
}

async function readTextOverlap(
  book: BookMetadata,
  chapterIndex: number,
  limit: number,
  signal?: AbortSignal
): Promise<string> {
  let overlap = '';
  for (let idx = chapterIndex + 1; idx < book.chapterCount && overlap.length < limit; idx++) {
    if (signal?.aborted) break;
    const chapter = await getChapter(book.pathHash, idx);
    if (!chapter) break;
    const text = extractBlocksFromHtml(chapter.html)[0]?.text ?? '';
    overlap += text.slice(0, limit - overlap.length);
  }
  return overlap;
}

export async function scanBook(
  options: SearchBookOptions,
  fileStore?: LocalFileStore
): Promise<SearchMatch[]> {
  const { book, query, fromBeginning, currentChapterIndex, maxResults = 120, signal } = options;

  const trimmed = query.trim();
  if (!trimmed || book.chapterCount <= 0 || signal?.aborted || maxResults <= 0) return [];

  const lowerQuery = trimmed.toLowerCase();
  const total = Math.max(1, book.chapterCount);
  const startIdx = fromBeginning ? 0 : Math.max(0, Math.min(total - 1, currentChapterIndex));

  if (book.format === 'epub') {
    return scanEpub(options, lowerQuery, startIdx, maxResults, fileStore);
  }

  return scanCachedBook(options, lowerQuery, total, startIdx, maxResults);
}

async function scanCachedBook(
  { book, metrics, signal, onProgress }: SearchBookOptions,
  lowerQuery: string,
  total: number,
  startIdx: number,
  maxResults: number
): Promise<SearchMatch[]> {
  const results: SearchMatch[] = [];
  let scanned = 0;

  for (let step = 0; step < total; step++) {
    if (signal?.aborted) break;
    const chIdx = (startIdx + step) % total;
    const chapter = await getChapter(book.pathHash, chIdx);
    scanned += 1;
    if (chapter) {
      const followingText =
        book.format === 'txt'
          ? await readTextOverlap(book, chIdx, lowerQuery.length - 1, signal)
          : undefined;
      if (signal?.aborted) break;
      const found = searchChapterRecord(
        chapter,
        lowerQuery,
        metrics,
        maxResults - results.length,
        followingText
      );
      results.push(...found);
    }
    if (scanned % 8 === 0 || scanned === total) {
      onProgress?.(scanned, total);
      await new Promise((r) => setTimeout(r, 0));
    }
    if (results.length >= maxResults) break;
  }

  return results;
}
