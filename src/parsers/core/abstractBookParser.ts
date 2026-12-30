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
      | 'docxSheetStarts'
      | 'docxPage'
    >
  >;

type Cleanup = (failed: boolean) => void | Promise<void>;

export class ParseJob {
  readonly writer: BoundedBookWriter;
  private readonly cleanups: Cleanup[] = [];
  private readonly successActions: (() => void)[] = [];

  constructor(
    readonly context: ParseContext,
    readonly signal?: AbortSignal
  ) {
    this.writer = new BoundedBookWriter(context.pathHash);
    this.defer(() => this.writer.discard());
  }

  defer(cleanup: Cleanup) {
    this.cleanups.push(cleanup);
  }

  onSuccess(action: () => void) {
    this.successActions.push(action);
  }

  complete() {
    for (const action of this.successActions) action();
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
    const metadata = await this.run(ctx, undefined, putBookMetadata);
    ctx.onProgress?.({ stage: 'saving', percent: 100 });
    return metadata;
  }

  parse(ctx: ParseContext, signal?: AbortSignal): Promise<BookMetadata> {
    return this.run(ctx, signal);
  }

  private async run(
    ctx: ParseContext,
    signal?: AbortSignal,
    save?: (metadata: BookMetadata) => Promise<unknown>
  ) {
    const job = new ParseJob(ctx, signal);
    let failed = true;
    let metadata: BookMetadata;
    try {
      job.throwIfAborted();
      const details = await this.parseBook(job);
      metadata = this.metadata(ctx, details);
      job.throwIfAborted();
      await job.writer.flush();
      failed = false;
    } finally {
      await job.dispose(failed);
      if (!failed) job.throwIfAborted();
    }
    if (save) await save(metadata);
    job.complete();
    return metadata;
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
    const metadata: BookMetadata = {
      pathHash: ctx.pathHash,
      relativePath: ctx.relativePath,
      fileName: ctx.fileName,
      fileSize: ctx.fileSize,
      opfsKey: ctx.opfsKey,
      archiveInnerPath: ctx.archiveInnerPath,
      ...(ctx.archiveDisplayPath && { archiveDisplayPath: ctx.archiveDisplayPath }),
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
    if (metadata.parserVersion === undefined) delete metadata.parserVersion;
    return metadata;
  }
}
