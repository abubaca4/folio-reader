import { putBookMetadata } from '@/storage/db';
import type { BookFormat, BookMetadata } from '@/types/book';
import { BoundedBookWriter } from './boundedBookWriter';
import type { BookFormatParser, ParseContext, ParseProgress } from './contracts';
import { formats } from './formats';
import { parserVersion } from './parserVersion';

type BookDetails = Pick<BookMetadata, 'chapterCount' | 'totalChars'> &
  Partial<
    Pick<
      BookMetadata,
      | 'title'
      | 'authors'
      | 'genres'
      | 'toc'
      | 'language'
      | 'year'
      | 'series'
      | 'seriesNumber'
      | 'annotation'
      | 'coverAssetId'
      | 'parserVersion'
      | 'contentHash'
      | 'textEncoding'
      | 'textEncodingUpdatedAt'
      | 'textEncodingFingerprint'
      | 'epubOpfDir'
      | 'spineHrefs'
      | 'chapterWeights'
      | 'chapterIds'
    >
  >;

type Cleanup = (failed: boolean) => void | Promise<void>;

export class ParseJob {
  readonly writer: BoundedBookWriter;
  private readonly cleanups: Cleanup[] = [];

  constructor(
    readonly context: ParseContext,
    private readonly signal?: AbortSignal
  ) {
    this.writer = new BoundedBookWriter(context.pathHash);
    this.defer(() => this.writer.discard());
  }

  defer(cleanup: Cleanup) {
    this.cleanups.push(cleanup);
  }

  throwIfAborted() {
    this.signal?.throwIfAborted();
  }

  report(stage: ParseProgress['stage'], percent: number) {
    this.throwIfAborted();
    this.context.onProgress?.({ stage, percent: Math.min(99, Math.max(0, percent || 0)) });
  }

  async dispose(failed: boolean) {
    let failure: { reason: unknown } | undefined;
    for (const cleanup of this.cleanups.reverse()) {
      try {
        await cleanup(failed);
      } catch (reason) {
        failure ??= { reason };
      }
    }
    if (failure && !failed) throw failure.reason;
  }
}

export abstract class AbstractBookParser implements BookFormatParser {
  abstract readonly format: BookFormat;

  get extensions(): readonly string[] {
    return formats[this.format].extensions;
  }

  canParse(fileName: string): boolean {
    const lower = fileName.toLowerCase();
    return this.extensions.some((extension) => lower.endsWith(extension));
  }

  // The compatibility entry point also saves metadata for direct callers.
  async ingest(ctx: ParseContext): Promise<BookMetadata> {
    const metadata = await this.parse(ctx);
    await putBookMetadata(metadata);
    ctx.onProgress?.({ stage: 'saving', percent: 100 });
    return metadata;
  }

  async parse(ctx: ParseContext, signal?: AbortSignal): Promise<BookMetadata> {
    const job = new ParseJob(ctx, signal);
    let failed = true;
    try {
      job.throwIfAborted();
      const details = await this.parseBook(job);
      const metadata = this.metadata(ctx, details);
      job.throwIfAborted();
      await job.writer.flush();
      failed = false;
      return metadata;
    } finally {
      await job.dispose(failed);
      if (!failed) job.throwIfAborted();
    }
  }

  protected abstract parseBook(job: ParseJob): Promise<BookDetails>;

  private metadata(ctx: ParseContext, details: BookDetails): BookMetadata {
    const { chapterCount, totalChars, chapterIds, chapterWeights } = details;
    if (
      !Number.isSafeInteger(chapterCount) ||
      chapterCount < 1 ||
      !Number.isSafeInteger(totalChars) ||
      totalChars < 0 ||
      (chapterIds && chapterIds.length !== chapterCount) ||
      (chapterWeights && chapterWeights.length !== chapterCount)
    ) {
      throw new Error('Invalid parser output dimensions');
    }
    const extension = this.extensions.find((ext) => ctx.fileName.toLowerCase().endsWith(ext));
    const now = Date.now();
    return {
      pathHash: ctx.pathHash,
      relativePath: ctx.relativePath,
      fileName: ctx.fileName,
      fileSize: ctx.fileSize,
      opfsKey: ctx.opfsKey,
      archiveInnerPath: ctx.archiveInnerPath,
      zipCodepage: ctx.zipCodepage,
      contentHash: ctx.contentHash,
      format: this.format,
      parserVersion: parserVersion(this.format),
      isPinned: false,
      addedAt: now,
      lastOpenedAt: ctx.cachedWithoutReading ? 0 : now,
      cachedWithoutReading: ctx.cachedWithoutReading,
      title: (extension && ctx.fileName.slice(0, -extension.length)) || ctx.fileName,
      authors: [],
      genres: [],
      toc: [],
      ...details,
    };
  }
}
