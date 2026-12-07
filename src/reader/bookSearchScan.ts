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
  parser.on('error', () => { /* Tolerate mismatched inline tags in older cached IR. */ });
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

export function searchChapterRecord(
  chapter: ChapterRecord,
  lowerQuery: string,
  metrics: BookChapterMetrics,
  remainingLimit: number
): SearchMatch[] {
  if (!lowerQuery || remainingLimit <= 0) return [];
  const matches: SearchMatch[] = [];
  const blocks = extractBlocksFromHtml(chapter.html);
  const queryLen = lowerQuery.length;

  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b]!;
    const lowerText = block.text.toLowerCase();
    let searchFrom = 0;

    while (searchFrom <= lowerText.length - queryLen) {
      const idx = lowerText.indexOf(lowerQuery, searchFrom);
      if (idx < 0) break;

      const contextBefore = block.text.slice(Math.max(0, idx - 20), idx);
      const matchText = block.text.slice(idx, idx + queryLen);
      const contextAfter = block.text.slice(
        idx,
        Math.min(block.text.length, idx + 20)
      );
      const snippetStart = Math.max(0, idx - 36);
      const snippetEnd = Math.min(block.text.length, idx + queryLen + 48);
      const prefix = snippetStart > 0 ? '…' : '';
      const suffix = snippetEnd < block.text.length ? '…' : '';
      const snippet = `${prefix}${block.text.slice(snippetStart, snippetEnd).trim()}${suffix}`;

      const chFrac = blocks.length <= 1 ? 0 : b / Math.max(1, blocks.length - 1);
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
      searchFrom = idx + Math.max(1, queryLen);
    }
  }

  return matches;
}

export async function scanBook(options: SearchBookOptions, fileStore?: LocalFileStore): Promise<SearchMatch[]> {
  const {
    book,
    metrics,
    query,
    fromBeginning,
    currentChapterIndex,
    maxResults = 120,
    signal,
    onProgress,
  } = options;

  const trimmed = query.trim();
  if (!trimmed || book.chapterCount <= 0 || signal?.aborted || maxResults <= 0) return [];

  const lowerQuery = trimmed.toLowerCase();
  const total = Math.max(1, book.chapterCount);
  const startIdx = fromBeginning
    ? 0
    : Math.max(0, Math.min(total - 1, currentChapterIndex));

  const results: SearchMatch[] = [];
  let scanned = 0;

  if (book.format === 'epub') {
    const { scanEpubChaptersForSearch } = await import('@/parsers/epubParser');
    await scanEpubChaptersForSearch(
      book,
      startIdx,
      (chapter) => {
        if (signal?.aborted) return false;
        const found = searchChapterRecord(
          chapter,
          lowerQuery,
          metrics,
          maxResults - results.length
        );
        results.push(...found);
        scanned += 1;
        onProgress?.(scanned, total);
        if (results.length >= maxResults) return false;
        return true;
      },
      signal,
      fileStore
    );
    return results;
  }

  for (let step = 0; step < total; step++) {
    if (signal?.aborted) break;
    const chIdx = (startIdx + step) % total;
    const chapter = await getChapter(book.pathHash, chIdx);
    scanned += 1;
    if (chapter) {
      const found = searchChapterRecord(
        chapter,
        lowerQuery,
        metrics,
        maxResults - results.length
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
