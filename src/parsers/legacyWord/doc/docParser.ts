import type { ParseJob } from '../../core/abstractBookParser';
import { AbstractLegacyWordParser } from '../abstractLegacyWordParser';
import { invalidDoc } from './binary';
import { WordCompoundFile } from './compoundFile';
import { docBlocks, singleByteBlocks } from './blocks';
import { readFib } from './fileInformation';
import { readFlatWordFib } from './flatWordHeader';
import { readPropertyRanges } from './properties';
import { readTextPieces } from './textPieces';
import { createWord6PictureLookup } from './word6/pictureLookup';
import { probeWord6Fib } from './word6/word6Header';
import { readWord6TextPieces } from './word6/word6TextPieces';

export class DocParser extends AbstractLegacyWordParser {
  readonly format = 'doc' as const;

  protected readBlocks(bytes: Uint8Array<ArrayBuffer>, job: ParseJob) {
    const flat = readFlatWordFib(bytes, bytes.length);
    if (flat) {
      if ('error' in flat) throw new Error(flat.error);
      return { blocks: singleByteBlocks(bytes, flat, job, { collapseCrLf: true }) };
    }
    const file = new WordCompoundFile(bytes);
    const doc = file.getStream('WordDocument');
    if (!doc) invalidDoc();
    const word6 = probeWord6Fib(doc, doc.length);
    if (word6) {
      if ('error' in word6) throw new Error(word6.error);
      return {
        blocks: singleByteBlocks(doc, word6, job, {
          pictureAt: createWord6PictureLookup(doc, word6.complex ? file : undefined),
          pieces: word6.complex ? readWord6TextPieces(doc, word6) : undefined,
        }),
      };
    }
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
