import { AbstractBookParser, type ParseJob } from '../core/abstractBookParser';
import { withEpubEntries } from '../packages/epubEntries';
import { readCover } from './cover';
import { readNavigation } from './navigation';
import { readEpubPackage } from './package';
import { readSpine } from './spine';

export class EpubParser extends AbstractBookParser {
  readonly format = 'epub' as const;

  protected async parseBook(job: ParseJob) {
    job.report('parsing', 15);
    return withEpubEntries(job.context.blob, async (findEntry) => {
      job.throwIfAborted();
      const book = await readEpubPackage(findEntry, () => job.report('parsing', 45));
      job.throwIfAborted();
      const { spineHrefs, chapterWeights } = readSpine(book, findEntry);
      const toc = await readNavigation(book, findEntry, spineHrefs, job.signal);
      job.report('parsing', 75);
      const coverAssetId = await readCover(book, findEntry, job);
      return {
        ...book.metadata,
        title: book.metadata.title || job.context.fileName.replace(/\.epub$/i, ''),
        epubOpfDir: book.opfDir,
        spineHrefs,
        chapterIds: spineHrefs,
        chapterWeights,
        chapterCount: spineHrefs.length,
        totalChars: chapterWeights.reduce((sum, weight) => sum + weight, 0),
        toc,
        coverAssetId,
      };
    });
  }
}
