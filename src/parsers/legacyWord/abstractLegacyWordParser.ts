import { AbstractBookParser, type ParseJob } from '../core/abstractBookParser';
import { WordBookBuilder } from './wordBookBuilder';
import type { WordBlock, WordDetails } from './wordBlocks';

export abstract class AbstractLegacyWordParser extends AbstractBookParser {
  abstract readonly format: 'doc' | 'rtf';

  protected async parseBook(job: ParseJob) {
    const bytes = new Uint8Array(await job.context.blob.arrayBuffer());
    job.throwIfAborted();
    const { blocks, details = {} } = this.readBlocks(bytes, job);
    return new WordBookBuilder(job.writer, this.format, details).build(
      blocks,
      job.context.fileName
    );
  }

  protected abstract readBlocks(
    bytes: Uint8Array<ArrayBuffer>,
    job: ParseJob
  ): { blocks: Iterable<WordBlock>; details?: WordDetails };
}
