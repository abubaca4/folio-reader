import { externalImageMarkup } from '../core/externalImages';
import { WORD_CHAPTER_CHARS, type WordRun } from './wordBlocks';

const INSTRUCTION_LIMIT = 8192;
const INCLUDE_PICTURE =
  /^\s*INCLUDEPICTURE\s+(?:"([^"\s]+)"|([^"\s]+))(?:\s+\\(?:d|\*\s+(?:MERGEFORMAT|CHARFORMAT)))*\s*$/i;

export class PictureFieldInstruction {
  private text: string | undefined = '';

  append(value: string): void {
    if (this.text === undefined) return;
    if (this.text.length + value.length > INSTRUCTION_LIMIT) this.invalidate();
    else this.text += value;
  }

  invalidate(): void {
    this.text = undefined;
  }

  image(): WordRun | undefined {
    const match = this.text?.match(INCLUDE_PICTURE);
    const imageMarkup = externalImageMarkup(match?.[1] ?? match?.[2], '');
    if (imageMarkup && imageMarkup.length <= WORD_CHAPTER_CHARS)
      return { text: '', style: 0, imageMarkup };
  }
}
