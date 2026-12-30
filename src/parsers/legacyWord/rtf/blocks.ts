import type { ParseJob } from '../../core/abstractBookParser';
import { WordStyle, type WordBlock, type WordDetails, type WordParagraph } from '../wordBlocks';
import { RtfInput, type ControlWord } from './controls';
import { RtfGroups, type Group } from './groups';
import { RtfPicture } from './pictures';
import { RtfText } from './text';

const ESCAPED = new Map([
  ['tab', '\t'],
  ['emdash', '\u2014'],
  ['endash', '\u2013'],
  ['emspace', '\u2003'],
  ['enspace', '\u2002'],
  ['qmspace', '\u2005'],
  ['bullet', '\u2022'],
  ['lquote', '\u2018'],
  ['rquote', '\u2019'],
  ['ldblquote', '\u201c'],
  ['rdblquote', '\u201d'],
  ['zwj', '\u200d'],
  ['zwnj', '\u200c'],
]);
const STYLE_FLAGS = new Map([
  ['b', WordStyle.Bold],
  ['i', WordStyle.Italic],
  ['ul', WordStyle.Underline],
  ['strike', WordStyle.Strike],
]);
const SYMBOLS = new Map([
  [126, '\u00a0'],
  [45, '\u00ad'],
  [95, '\u2011'],
]);
const BODY_CODEPAGES = new Map([
  ['mac', 10000],
  ['pc', 437],
  ['pca', 850],
]);
const PARAGRAPH_ENDS = new Set(['par', 'page', 'sect', 'cell']);

class RtfBlocks {
  private text = new RtfText();
  private groups: RtfGroups;
  private imageInParagraph = false;

  constructor(
    private readonly input: RtfInput,
    details: WordDetails
  ) {
    this.groups = new RtfGroups(details);
  }

  *read(job: ParseJob): Generator<WordBlock> {
    let nextProgress = 65536;
    const { input, groups, text } = this;
    while (input.position < input.bytes.length) {
      if (input.position >= nextProgress) {
        job.report('parsing', Math.round((input.position / input.bytes.length) * 95));
        nextProgress = input.position + 65536;
      }
      const byte = input.readByte();
      switch (byte) {
        case 123:
          text.endGroupText(groups.current);
          groups.open();
          break;
        case 125:
          yield* this.closeGroup();
          if (groups.isOutsideRoot) {
            if (text.hasRuns) yield text.paragraph();
            return;
          }
          break;
        case 92: {
          const paragraph = this.readControl();
          if (paragraph) yield paragraph;
          break;
        }
        case 10:
        case 13:
          break;
        default:
          this.readText(byte);
      }
    }
    throw new Error('Unclosed RTF group');
  }

  private *closeGroup(): Generator<WordBlock> {
    const group = this.groups.current;
    this.text.endGroupText(group);
    const picture = this.groups.close()?.finish();
    if (!picture) {
      const image = group.fieldRoot ? group.field?.instruction.image() : undefined;
      if (image) this.text.appendImage(image);
      return;
    }
    group.field?.instruction.invalidate();
    if (this.text.hasRuns) yield this.text.paragraph(group.heading);
    this.imageInParagraph = true;
    yield picture;
  }

  private readText(byte: number): void {
    const group = this.groups.current;
    if (group.destination === 'picture' && group.picture?.type) group.picture.readHexByte(byte);
    else this.text.byte(group, byte);
  }

  private readControl(): WordParagraph | undefined {
    const { input, text } = this;
    const group = this.groups.current;
    const control = input.readControlWord();
    if (control) {
      text.flush(group);
      return this.applyControl(control, group);
    }
    const symbol = input.readByte();
    if (symbol === 39) {
      const byte = input.readHexEscape();
      if (byte >= 0) text.byte(group, byte);
      else if (group.destination === 'instruction') group.field?.instruction.invalidate();
      return;
    }
    if (symbol === 92 || symbol === 123 || symbol === 125) {
      text.byte(group, symbol);
      return;
    }
    text.flush(group);
    return this.applySymbol(symbol, group);
  }

  private applySymbol(symbol: number, group: Group): WordParagraph | undefined {
    if (group.destination === 'instruction') {
      if (!this.text.skipFallback()) group.field?.instruction.invalidate();
      return;
    }
    if (symbol === 42) {
      group.ignorable = true;
      return;
    }
    const value = SYMBOLS.get(symbol);
    if (value) {
      if (!this.text.skipFallback()) this.text.append(group, value);
      return;
    }
    if ((symbol !== 10 && symbol !== 13) || group.destination !== 'body') return;
    if (symbol === 13) this.input.skipLineFeed();
    if (this.text.skipFallback()) return;
    return this.endParagraph(group.heading, true);
  }

  private applyControl(control: ControlWord, group: Group): WordParagraph | undefined {
    const { word, parameter } = control;
    if (word === 'bin') {
      this.readBinary(group, parameter);
      return;
    }
    if (this.text.skipFallback() || !this.groups.acceptsControl(word)) return;
    if (this.applyTextControl(control, group) || this.groups.visitDestination(word)) return;
    switch (group.destination) {
      case 'font':
        if (group.font !== undefined && parameter !== undefined) {
          this.text.recordFont(group.font, word, parameter);
        }
        break;
      case 'body':
        this.applyStyleControl(control, group);
        return this.applyBodyControl(control, group);
      case 'styles':
        this.applyStyleControl(control, group);
        break;
      case 'picture':
        group.picture?.applyControl(word);
    }
  }

  private readBinary(group: Group, length: number | undefined): void {
    const bytes = this.input.readBinary(length);
    if (this.text.skipFallback()) return;
    if (group.destination === 'instruction') group.field?.instruction.invalidate();
    else if (group.destination === 'picture' && group.picture?.type) {
      group.picture.readBinary(bytes);
    }
  }

  private applyTextControl({ word, parameter }: ControlWord, group: Group): boolean {
    const escaped = ESCAPED.get(word);
    if (escaped) {
      this.text.append(group, escaped);
      return true;
    }
    if (word === 'upr') group.alternateGroups = 2;
    if (parameter === undefined) return false;
    switch (word) {
      case 'u':
        this.text.unicode(group, parameter);
        return true;
      case 'uc':
        group.unicodeSkip = Math.max(0, parameter);
        return true;
      case 'f':
        group.font = parameter;
        return true;
      default:
        return false;
    }
  }

  private applyStyleControl({ word, parameter }: ControlWord, group: Group): void {
    switch (word) {
      case 's':
        if (parameter !== undefined) this.groups.applyStyle(parameter);
        break;
      case 'outlinelevel':
        if (parameter !== undefined) {
          group.heading = parameter >= 0 && parameter < 9 ? parameter + 1 : undefined;
        }
        break;
      case 'pard':
        group.heading = undefined;
        break;
      case 'plain':
        group.style = 0;
        group.font = this.text.defaultFont;
        break;
      case 'ulnone':
        group.style &= ~WordStyle.Underline;
        break;
      default: {
        const flag = STYLE_FLAGS.get(word);
        if (flag) group.style = parameter === 0 ? group.style & ~flag : group.style | flag;
      }
    }
  }

  private applyBodyControl(control: ControlWord, group: Group): WordParagraph | undefined {
    const { word, parameter } = control;
    const codepage = BODY_CODEPAGES.get(word);
    if (codepage) group.codepage = codepage;
    else if (word === 'ansicpg' && parameter !== undefined) group.codepage = parameter;
    else if (word === 'deff' && parameter !== undefined) this.text.defaultFont = parameter;
    else if (word === 'line') this.text.append(group, '\n');
    else if (word === 'pict') {
      group.destination = 'picture';
      group.picture = new RtfPicture(control.offset);
    } else if (PARAGRAPH_ENDS.has(word)) {
      return this.endParagraph(group.heading, word === 'par' && !this.imageInParagraph);
    }
  }

  private endParagraph(heading: number | undefined, keepEmpty: boolean): WordParagraph | undefined {
    this.imageInParagraph = false;
    if (keepEmpty || this.text.hasRuns) return this.text.paragraph(heading);
  }
}

export function rtfBlocks(
  bytes: Uint8Array,
  details: WordDetails,
  job: ParseJob
): Generator<WordBlock> {
  return new RtfBlocks(new RtfInput(bytes), details).read(job);
}
