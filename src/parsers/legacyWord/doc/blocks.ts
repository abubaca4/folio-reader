import type { ParseJob } from '../../core/abstractBookParser';
import type { WordBlock, WordImageBlock, WordRun } from '../wordBlocks';
import type { WordTextRange } from './binary';
import { DocFields } from './fields';
import { inlinePicture } from './pictures';
import { headingAt, type PropertyRange } from './properties';
import { readRuns, type DocRun } from './runs';
import type { TextPiece } from './textPieces';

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
    if (!text) return;
    if (this.fields.hidden) {
      this.fields.append(text);
      return;
    }
    const previous = this.runs.at(-1);
    if (previous?.style === style && !previous.imageMarkup) previous.text += text;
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

  private *emitImage(image: WordImageBlock): Generator<WordBlock> {
    if (this.runs.length) yield this.takeParagraph();
    yield image;
    this.imageInParagraph = true;
  }

  *consumeRun({ text, style, position, charBytes, picture }: DocRun): Generator<WordBlock> {
    let start = 0;
    // oxlint-disable-next-line no-control-regex -- DOC control codes delimit text runs.
    for (const match of text.matchAll(/[\u0000-\u0008\u000a-\u001f]/g)) {
      this.append(text.slice(start, match.index), style);
      start = match.index + 1;
      const control = match[0];
      if (PARAGRAPH_ENDS.has(control)) {
        this.fields.consume(control);
        const paragraph = this.endParagraph(position + match.index * charBytes);
        if (paragraph) yield paragraph;
      } else if (control === '\x01') {
        const image = this.fields.hidden
          ? undefined
          : this.pictureAt(position + match.index * charBytes, picture);
        if (image) {
          this.fields.discardPictureField();
          yield* this.emitImage(image);
        } else if (this.fields.hidden) {
          this.fields.discardPictureField();
        }
      } else {
        const image = this.fields.consume(control);
        if (image) this.runs.push(image);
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

export function* singleByteBlocks(
  doc: Uint8Array,
  range: WordTextRange,
  job: ParseJob,
  {
    collapseCrLf = false,
    pictureAt = () => undefined,
    pieces = [range],
  }: {
    collapseCrLf?: boolean;
    pictureAt?: (position: number) => WordImageBlock | undefined;
    pieces?: Iterable<Pick<WordTextRange, 'offset' | 'length'>>;
  }
): Generator<WordBlock> {
  const reader = new DocBlockReader([], pictureAt);
  const decoder = new TextDecoder(range.encoding);
  let consumed = 0;
  let previousEndedWithCr = false;
  for (const { offset, length } of singleByteChunks(pieces)) {
    let text = decoder.decode(doc.subarray(offset, offset + length));
    if (collapseCrLf) {
      if (previousEndedWithCr && text.startsWith('\n')) text = text.slice(1);
      previousEndedWithCr = text.endsWith('\r');
      text = text.replaceAll('\r\n', '\r');
    }
    yield* reader.consumeRun({
      text,
      position: offset,
      style: 0,
      charBytes: 1,
      picture: undefined,
    });
    consumed += length;
    job.report('parsing', 20 + Math.round((consumed / range.length) * 75));
  }
  yield* reader.finish();
}

function* singleByteChunks(pieces: Iterable<Pick<WordTextRange, 'offset' | 'length'>>) {
  for (const { offset, length } of pieces) {
    const end = offset + length;
    for (let position = offset; position < end;) {
      const size = Math.min(32 * 1024, end - position);
      yield { offset: position, length: size };
      position += size;
    }
  }
}
