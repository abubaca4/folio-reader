import type { ParseJob } from '../../core/abstractBookParser';
import { AbstractLegacyWordParser } from '../abstractLegacyWordParser';
import type { WordDetails } from '../wordBlocks';
import { rtfBlocks } from './blocks';
import { isDigit } from './controls';

export class RtfParser extends AbstractLegacyWordParser {
  readonly format = 'rtf' as const;

  protected readBlocks(bytes: Uint8Array<ArrayBuffer>, job: ParseJob) {
    let start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    while (bytes[start] === 9 || bytes[start] === 10 || bytes[start] === 13 || bytes[start] === 32)
      start++;
    if (
      bytes[start] !== 123 ||
      bytes[start + 1] !== 92 ||
      bytes[start + 2] !== 114 ||
      bytes[start + 3] !== 116 ||
      bytes[start + 4] !== 102 ||
      !isDigit(bytes[start + 5]!)
    )
      throw new Error('Expected an RTF document');
    const details: WordDetails = {};
    return { blocks: rtfBlocks(bytes.subarray(start), details, job), details };
  }
}
