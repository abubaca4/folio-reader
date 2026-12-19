import type { ParseJob } from '../../core/abstractBookParser';
import { AbstractLegacyWordParser } from '../abstractLegacyWordParser';
import { invalidDoc } from './binary';
import { WordCompoundFile } from './compoundFile';
import { docBlocks } from './blocks';
import { readFib } from './fileInformation';
import { readPropertyRanges } from './properties';
import { readTextPieces } from './textPieces';

export class DocParser extends AbstractLegacyWordParser {
  readonly format = 'doc' as const;

  protected readBlocks(bytes: Uint8Array<ArrayBuffer>, job: ParseJob) {
    const file = new WordCompoundFile(bytes);
    const doc = file.getStream('WordDocument');
    if (!doc) invalidDoc();
    const fib = readFib(doc);
    const table = file.getStream(fib.tableName);
    if (!table) invalidDoc();
    const pieces = readTextPieces(fib.tableRecord(table, 33), fib.textLength, doc.length);
    const paragraphs = readPropertyRanges(doc, fib.tableRecord(table, 13), true);
    const characters = readPropertyRanges(doc, fib.tableRecord(table, 12), false);
    const data = file.getStream('Data');
    return { blocks: docBlocks(doc, data, pieces, paragraphs, characters, job) };
  }
}
