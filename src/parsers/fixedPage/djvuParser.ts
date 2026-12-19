import type { ParseJob } from '../core/abstractBookParser';
import { AbstractFixedPageParser } from './abstractFixedPageParser';
import { openDjvu, type DjvuDocument } from './djvuSource';

export class DjvuParser extends AbstractFixedPageParser<DjvuDocument> {
  readonly format = 'djvu' as const;

  protected open({ context, signal }: ParseJob) {
    return openDjvu(context.blob, signal);
  }

  protected async describe(document: DjvuDocument, job: ParseJob) {
    const outline = await document.readOutline(job.signal).catch(() => undefined);
    // Leave transient failures unversioned so the cached scan can retry later.
    return outline ? { toc: outline.toc } : { parserVersion: undefined };
  }
}
