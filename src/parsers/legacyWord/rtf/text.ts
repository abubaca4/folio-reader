import type { WordParagraph, WordRun } from '../wordBlocks';
import type { Group } from './groups';

const CHARSET_CODEPAGE = new Map([
  [77, 10000],
  [128, 932],
  [129, 949],
  [134, 936],
  [136, 950],
  [161, 1253],
  [162, 1254],
  [163, 1258],
  [177, 1255],
  [178, 1256],
  [186, 1257],
  [204, 1251],
  [222, 874],
  [238, 1250],
  [255, 866],
]);
const CODEPAGE_LABELS = new Map([
  [437, 'ibm437'],
  [866, 'ibm866'],
  [874, 'windows-874'],
  [932, 'shift_jis'],
  [936, 'gbk'],
  [949, 'euc-kr'],
  [950, 'big5'],
  [10000, 'macintosh'],
  [1361, 'euc-kr'],
  [65001, 'utf-8'],
]);

export class RtfText {
  private fonts = new Map<number, number>();
  private decoders = new Map<number, TextDecoder>();
  private runs: WordRun[] = [];
  private pending = new Uint8Array(8192);
  private pendingLength = 0;
  private activeDecoder?: TextDecoder;
  private fallback = 0;
  defaultFont?: number;

  get hasRuns(): boolean {
    return this.runs.length > 0;
  }

  paragraph(heading?: number): WordParagraph {
    const runs = this.runs;
    this.runs = [];
    return { kind: 'paragraph', runs, heading };
  }

  appendImage(image: WordRun): void {
    this.runs.push(image);
  }

  append(group: Group, value: string): void {
    if (!value) return;
    if (group.metadata) group.metadata.push(value);
    else if (group.destination === 'instruction') group.field?.instruction.append(value);
    else if (group.destination === 'body') {
      const previous = this.runs.at(-1);
      if (previous?.style === group.style && !previous.imageMarkup) previous.text += value;
      else this.runs.push({ text: value, style: group.style });
    }
  }

  recordFont(font: number, word: string, value: number): void {
    const codepage =
      word === 'cpg' ? value : word === 'fcharset' ? CHARSET_CODEPAGE.get(value) : undefined;
    if (codepage) this.fonts.set(font, codepage);
  }

  private getDecoder(group: Group): TextDecoder {
    const font = group.font ?? this.defaultFont;
    const codepage = (font === undefined ? undefined : this.fonts.get(font)) ?? group.codepage;
    let decoder = this.decoders.get(codepage);
    if (!decoder) {
      try {
        decoder = new TextDecoder(CODEPAGE_LABELS.get(codepage) ?? `windows-${codepage}`, {
          ignoreBOM: true,
        });
      } catch {
        decoder = new TextDecoder('windows-1252');
      }
      this.decoders.set(codepage, decoder);
    }
    return decoder;
  }

  flush(group: Group, stream = false): void {
    if (!this.pendingLength && !this.activeDecoder) return;
    const decoder = this.activeDecoder ?? this.getDecoder(group);
    this.append(group, decoder.decode(this.pending.subarray(0, this.pendingLength), { stream }));
    this.pendingLength = 0;
    this.activeDecoder = stream ? decoder : undefined;
  }

  byte(group: Group, byte: number): void {
    if (this.skipFallback()) return;
    if (group.destination === 'body' || group.destination === 'instruction' || group.metadata) {
      this.pending[this.pendingLength++] = byte;
      if (this.pendingLength === this.pending.length) this.flush(group, true);
    }
  }

  unicode(group: Group, parameter: number): void {
    this.append(group, String.fromCharCode(parameter));
    this.fallback = group.unicodeSkip;
  }

  skipFallback(): boolean {
    if (this.fallback <= 0) return false;
    this.fallback--;
    return true;
  }

  endGroupText(group: Group): void {
    this.flush(group);
    this.fallback = 0;
  }
}
