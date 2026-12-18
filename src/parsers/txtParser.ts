import { putBookMetadata, putChaptersBatch } from '@/storage/db';
import type { BookMetadata, ChapterRecord } from '@/types/book';
import { escapeHtml } from '@/utils/xmlSanitize';
import { PARSER_VERSION } from './core/version';
import type { BookFormatParser, ParseContext } from './core/contracts';

const SEGMENT_CHARS = 40 * 1024;
const CHAPTER_BATCH_SIZE = 8;

function segmentEnd(text: string, start: number): number {
  const limit = start + SEGMENT_CHARS;
  const lineSearchStart = limit - 8 * 1024;
  const lastLineBreak = text.slice(lineSearchStart, limit).lastIndexOf('\n');
  if (lastLineBreak !== -1) return lineSearchStart + lastLineBreak + 1;

  const spaceSearchStart = limit - 256;
  const lastSpace = text.slice(spaceSearchStart, limit).lastIndexOf(' ');
  if (lastSpace !== -1) return spaceSearchStart + lastSpace + 1;

  // In a line with no natural break, keep surrogate pairs in the same segment.
  const precedingUnit = text.charCodeAt(limit - 1);
  return precedingUnit >= 0xd800 && precedingUnit <= 0xdbff ? limit - 1 : limit;
}

export class TxtParser implements BookFormatParser {
  readonly format = 'txt' as const;
  readonly extensions = ['.txt'] as const;

  canParse(fileName: string): boolean {
    return fileName.toLowerCase().endsWith('.txt');
  }

  async ingest(ctx: ParseContext): Promise<BookMetadata> {
    const {
      blob,
      pathHash,
      relativePath,
      fileName,
      fileSize,
      opfsKey,
      archiveInnerPath,
      zipCodepage,
    } = ctx;
    let encoding = ctx.textEncoding;
    if (!encoding) {
      const { detectTextEncoding, TEXT_ENCODING_SAMPLE_BYTES } = await import('./textEncoding');
      encoding = detectTextEncoding(
        new Uint8Array(await blob.slice(0, TEXT_ENCODING_SAMPLE_BYTES).arrayBuffer())
      );
    }
    const decoder = new TextDecoder(encoding);
    const chapterWeights: number[] = [];
    const chapterIds: string[] = [];
    const batch: ChapterRecord[] = [];
    let totalChars = 0;
    let pendingText = '';
    let pendingCarriageReturn = false;

    const emitSegment = (text: string) => {
      const chapterIndex = chapterIds.length;
      const chapterId = `txt-${chapterIndex}`;
      batch.push({
        pathHash: ctx.stagedTextKey ?? pathHash,
        chapterIndex,
        chapterId,
        title: '',
        html: `<div class="txt-block" data-block="0">${escapeHtml(text)}</div>`,
        charCount: text.length,
        cumulativeCharOffset: totalChars,
        blockCount: 1,
      });
      chapterIds.push(chapterId);
      chapterWeights.push(Math.max(1, text.length));
      totalChars += text.length;
    };

    const consume = async (text: string, final = false): Promise<void> => {
      if (pendingCarriageReturn) text = '\r' + text;
      pendingCarriageReturn = !final && text.endsWith('\r');
      if (pendingCarriageReturn) text = text.slice(0, -1);
      // Normalize line endings and replace NULs, which the HTML parser would drop.
      const normalized = pendingText + text.replace(/\r\n?/g, '\n').replace(/\0/g, '\ufffd');
      let start = 0;
      while (normalized.length - start > SEGMENT_CHARS) {
        const end = segmentEnd(normalized, start);
        emitSegment(normalized.slice(start, end));
        start = end;
        if (batch.length >= CHAPTER_BATCH_SIZE) await putChaptersBatch(batch.splice(0));
      }
      pendingText = normalized.slice(start);
    };

    const reader = blob.stream().getReader();
    let bytesRead = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        await consume(decoder.decode(value, { stream: true }));
        bytesRead += value.byteLength;
        ctx.onProgress?.({ stage: 'parsing', percent: Math.round((bytesRead / blob.size) * 95) });
      }
      await consume(decoder.decode(), true);
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }

    if (pendingText || chapterIds.length === 0) emitSegment(pendingText);
    if (batch.length) await putChaptersBatch(batch);

    const now = Date.now();
    const metadata: BookMetadata = {
      pathHash,
      relativePath,
      fileName,
      format: this.format,
      title: fileName.replace(/\.txt$/i, '') || fileName,
      authors: [],
      genres: [],
      chapterCount: chapterIds.length,
      totalChars,
      fileSize,
      parserVersion: PARSER_VERSION,
      isPinned: false,
      lastOpenedAt: ctx.cachedWithoutReading ? 0 : now,
      cachedWithoutReading: ctx.cachedWithoutReading,
      addedAt: now,
      opfsKey,
      archiveInnerPath,
      zipCodepage,
      textEncoding: decoder.encoding,
      textEncodingUpdatedAt: ctx.textEncodingUpdatedAt ?? 0,
      textEncodingFingerprint: ctx.textEncodingFingerprint,
      contentHash: ctx.contentHash,
      chapterWeights,
      chapterIds,
      toc: [],
    };
    if (!ctx.stagedTextKey) await putBookMetadata(metadata);
    ctx.onProgress?.({ stage: 'saving', percent: 100 });
    return metadata;
  }
}
