import type { ParseJob } from '../../core/abstractBookParser';
import type { WordBlock, WordImageBlock, WordRun } from '../wordBlocks';
import { DocFields } from './fields';
import { inlinePicture } from './pictures';
import { headingAt, type PropertyRange } from './properties';
import { readRuns, type DocRun } from './runs';
import type { TextPiece } from './textPieces';
import { createWord6PictureLookup } from './word6/pictureLookup';
import type { Word6Text } from './word6/word6Header';

const PARAGRAPH_ENDS = new Set(['\r', '\n', '\x07', '\x0c']);
const TEXT_CONTROLS = new Map([
  ['\x0b', '\n'],
  ['\x1e', '\u2011'],
  ['\x1f', '\u00ad'],
]);

class DocBlockReader {
  private readonly fields = new DocFields();
  private runs: WordRun[] = [];
  private imageInParagraph = false;

  constructor(
    private readonly paragraphs: PropertyRange[],
    private readonly pictureAt: (position: number, offset?: number) => WordImageBlock | undefined
  ) {}

  private append(text: string, style: number): void {
    if (!text || this.fields.hidden) return;
    const previous = this.runs.at(-1);
    if (previous?.style === style) previous.text += text;
    else this.runs.push({ text, style });
  }

  private takeParagraph(heading?: number): WordBlock {
    const runs = this.runs;
    this.runs = [];
    return { kind: 'paragraph', runs, heading };
  }

  private endParagraph(position: number): WordBlock | undefined {
    const hasParagraph = this.runs.length || (!this.imageInParagraph && !this.fields.hidden);
    this.imageInParagraph = false;
    return hasParagraph ? this.takeParagraph(headingAt(this.paragraphs, position)) : undefined;
  }

  *consumeRun({ text, style, position, charBytes, picture }: DocRun): Generator<WordBlock> {
    let start = 0;
    // oxlint-disable-next-line no-control-regex -- DOC control codes delimit text runs.
    for (const match of text.matchAll(/[\u0000-\u0008\u000a-\u001f]/g)) {
      this.append(text.slice(start, match.index), style);
      start = match.index + 1;
      const control = match[0];
      if (PARAGRAPH_ENDS.has(control)) {
        const paragraph = this.endParagraph(position + match.index * charBytes);
        if (paragraph) yield paragraph;
      } else if (control === '\x01') {
        const image = this.fields.hidden
          ? undefined
          : this.pictureAt(position + match.index * charBytes, picture);
        if (image) {
          if (this.runs.length) yield this.takeParagraph();
          yield image;
          this.imageInParagraph = true;
        }
      } else {
        this.fields.consume(control);
        this.append(TEXT_CONTROLS.get(control) ?? '', style);
      }
    }
    this.append(text.slice(start), style);
  }

  *finish(): Generator<WordBlock> {
    if (this.runs.length) yield this.takeParagraph();
  }
}

export function* docBlocks(
  doc: Uint8Array,
  data: Uint8Array | undefined,
  pieces: TextPiece[],
  paragraphs: PropertyRange[],
  characters: PropertyRange[],
  job: ParseJob
): Generator<WordBlock> {
  const reader = new DocBlockReader(paragraphs, (_position, picture) =>
    picture === undefined ? undefined : inlinePicture(data, picture, job.signal)
  );
  for (const [index, piece] of pieces.entries()) {
    for (const run of readRuns(doc, piece, characters)) yield* reader.consumeRun(run);
    job.report('parsing', 20 + Math.round(((index + 1) / pieces.length) * 75));
  }
  yield* reader.finish();
}

export function* word6Blocks(
  doc: Uint8Array,
  { offset, length, encoding }: Word6Text,
  job: ParseJob
): Generator<WordBlock> {
  const reader = new DocBlockReader([], createWord6PictureLookup(doc));
  const decoder = new TextDecoder(encoding);
  const textEnd = offset + length;
  for (let position = offset; position < textEnd;) {
    const end = Math.min(position + 32 * 1024, textEnd);
    const text = decoder.decode(doc.subarray(position, end));
    yield* reader.consumeRun({ text, position, style: 0, charBytes: 1, picture: undefined });
    job.report('parsing', 20 + Math.round(((end - offset) / length) * 75));
    position = end;
  }
  yield* reader.finish();
}
