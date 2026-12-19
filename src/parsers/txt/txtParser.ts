import { escapeHtml } from '@/utils/xmlSanitize';
import { AbstractBookParser, type ParseJob } from '../core/abstractBookParser';

const SEGMENT_CHARS = 40 * 1024;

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

export class TxtParser extends AbstractBookParser {
  readonly format = 'txt' as const;

  protected async parseBook(job: ParseJob) {
    const ctx = job.context;
    const { blob } = ctx;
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
    let totalChars = 0;
    let pendingText = '';
    let pendingCarriageReturn = false;

    const emitSegment = (text: string) => {
      const chapterIndex = chapterIds.length;
      const chapterId = `txt-${chapterIndex}`;
      const write = job.writer.chapter({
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
      return write;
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
        const write = emitSegment(normalized.slice(start, end));
        start = end;
        if (write) await write;
      }
      pendingText = normalized.slice(start);
    };

    const reader = blob.stream().getReader();
    let streamDone = false;
    job.defer(async () => {
      try {
        if (!streamDone) await reader.cancel().catch(() => {});
      } finally {
        reader.releaseLock();
      }
    });
    let bytesRead = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      await consume(decoder.decode(value, { stream: true }));
      bytesRead += value.byteLength;
      job.report('parsing', Math.min(95, Math.round((bytesRead / blob.size) * 95)));
    }
    streamDone = true;
    await consume(decoder.decode(), true);

    if (pendingText || chapterIds.length === 0) await emitSegment(pendingText);

    return {
      chapterCount: chapterIds.length,
      totalChars,
      textEncoding: decoder.encoding,
      textEncodingUpdatedAt: ctx.textEncodingUpdatedAt ?? 0,
      textEncodingFingerprint: ctx.textEncodingFingerprint,
      chapterWeights,
      chapterIds,
    };
  }
}
