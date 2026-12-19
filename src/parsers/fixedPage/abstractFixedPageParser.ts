import type { BookMetadata } from '@/types/book';
import { AbstractBookParser, type ParseJob } from '../core/abstractBookParser';

interface FixedPageSession {
  numPages: number;
  destroy(): void | Promise<void>;
}

type FixedPageDetails = Partial<Pick<BookMetadata, 'title' | 'authors' | 'toc' | 'parserVersion'>>;

export abstract class AbstractFixedPageParser<
  Session extends FixedPageSession,
> extends AbstractBookParser {
  abstract readonly format: 'pdf' | 'djvu';

  protected async parseBook(job: ParseJob) {
    const session = await this.open(job);
    job.defer(() => session.destroy());
    job.report('parsing', 60);
    const details = await this.describe(session, job);
    return { ...details, chapterCount: session.numPages, totalChars: 0 };
  }

  protected abstract open(job: ParseJob): Promise<Session>;
  protected abstract describe(session: Session, job: ParseJob): Promise<FixedPageDetails>;
}
