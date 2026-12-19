import { getChapter, putAssetsBatch, putChaptersBatch, putFootnotesBatch } from '@/storage/db';
import type { AssetRecord, ChapterRecord, FootnoteRecord } from '@/types/book';

class Batch<T> {
  private rows: T[] = [];
  private pending?: Promise<void>;

  constructor(
    private readonly limit: number,
    private readonly write: (rows: T[]) => Promise<void>
  ) {}

  add(row: T): Promise<void> | undefined {
    if (this.pending) throw new Error('Wait for the current parser write before adding records');
    this.rows.push(row);
    if (this.rows.length === this.limit) return this.flush();
  }

  flush(): Promise<void> | undefined {
    if (this.pending || !this.rows.length) return this.pending;
    const rows = this.rows;
    this.rows = [];
    this.pending = this.write(rows).then(() => {
      this.pending = undefined;
    });
    // The parse can fail before the producer awaits the write.
    void this.pending.catch(() => {});
    return this.pending;
  }

  async discard(): Promise<void> {
    this.rows = [];
    await this.pending;
  }
}

export class BoundedBookWriter {
  private readonly chapters = new Batch(8, putChaptersBatch);
  private readonly footnotes = new Batch(32, putFootnotesBatch);
  private readonly assets = new Batch(1, putAssetsBatch);

  constructor(private readonly pathHash: string) {}

  chapter(record: Omit<ChapterRecord, 'pathHash'>) {
    return this.chapters.add({ ...record, pathHash: this.pathHash });
  }

  footnote(record: Omit<FootnoteRecord, 'pathHash'>) {
    return this.footnotes.add({ ...record, pathHash: this.pathHash });
  }

  asset(record: Omit<AssetRecord, 'pathHash'>) {
    return this.assets.add({ ...record, pathHash: this.pathHash });
  }

  async readChapter(index: number) {
    await this.chapters.flush();
    return getChapter(this.pathHash, index);
  }

  async flush() {
    await this.chapters.flush();
    await this.footnotes.flush();
    await this.assets.flush();
  }

  async discard() {
    const results = await Promise.allSettled([
      this.chapters.discard(),
      this.footnotes.discard(),
      this.assets.discard(),
    ]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}
