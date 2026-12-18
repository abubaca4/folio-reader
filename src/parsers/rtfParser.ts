import type { BookMetadata } from '@/types/book';
import {
  rasterType,
  saveWordBook,
  WordStyle,
  type WordBlock,
  type WordDetails,
  type WordImage,
  type WordRun,
} from './legacyWordBook';
import type { BookFormatParser, ParseContext } from './core/contracts';

type Destination = 'body' | 'ignore' | 'font' | 'styles' | 'info' | 'title' | 'author' | 'picture';

interface Picture {
  offset: number;
  type?: string;
  parts: Uint8Array<ArrayBuffer>[];
  bytes: number[];
  length: number;
  halfByte?: number;
  invalid?: boolean;
}

interface Group {
  destination: Destination;
  codepage: number;
  font?: number;
  unicodeSkip: number;
  style: number;
  heading?: number;
  styleDefinition?: number;
  picture?: Picture;
  metadata?: string[];
  ignorable: boolean;
  alternateGroups?: number;
}

const PICTURE_LIMIT = 32 * 1024 * 1024;
const DEPTH_LIMIT = 2048;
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
const IGNORED = new Set([
  'annotation',
  'background',
  'colortbl',
  'creatim',
  'datastore',
  'doccomm',
  'filetbl',
  'fldinst',
  'footer',
  'footerf',
  'footerl',
  'footerr',
  'footnote',
  'generator',
  'header',
  'headerf',
  'headerl',
  'headerr',
  'listoverridetable',
  'listtable',
  'nonshppict',
  'objdata',
  'object',
  'operator',
  'pn',
  'pntxta',
  'pntxtb',
  'printim',
  'revtbl',
  'revtim',
  'rsidtbl',
  'shp',
  'themedata',
  'xmlnstbl',
]);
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

function isLetter(byte: number): boolean {
  return (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122);
}

function isDigit(byte: number): boolean {
  return byte >= 48 && byte <= 57;
}

function hexDigit(byte: number): number {
  if (isDigit(byte)) return byte - 48;
  const lower = byte | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

function pushPictureByte(picture: Picture, byte: number) {
  if (picture.invalid) return;
  if (++picture.length > PICTURE_LIMIT) {
    picture.invalid = true;
    picture.parts.length = 0;
    picture.bytes.length = 0;
    return;
  }
  picture.bytes.push(byte);
  if (picture.bytes.length === 8192) {
    picture.parts.push(Uint8Array.from(picture.bytes));
    picture.bytes.length = 0;
  }
}

function finishPicture(picture: Picture): WordImage | undefined {
  if (picture.invalid || picture.halfByte !== undefined || !picture.type) return undefined;
  if (picture.bytes.length) picture.parts.push(Uint8Array.from(picture.bytes));
  if (rasterType(picture.parts[0] ?? new Uint8Array()) !== picture.type) return undefined;
  return {
    kind: 'image',
    assetId: `rtf-picture-${picture.offset}`,
    blob: new Blob(picture.parts, { type: picture.type }),
  };
}

function* rtfBlocks(
  bytes: Uint8Array,
  details: WordDetails,
  ctx: ParseContext
): Generator<WordBlock> {
  const fonts = new Map<number, number>();
  const styles = new Map<number, { heading?: number; flags: number }>();
  const decoders = new Map<number, TextDecoder>();
  const stack: Group[] = [];
  let state: Group = {
    destination: 'body',
    codepage: 1252,
    unicodeSkip: 1,
    style: 0,
    ignorable: false,
  };
  let defaultFont: number | undefined;
  let fallback = 0;
  let runs: WordRun[] = [];
  let imageInParagraph = false;
  const pending = new Uint8Array(8192);
  let pendingLength = 0;
  let activeDecoder: TextDecoder | undefined;
  let nextProgress = 65536;

  const append = (text: string) => {
    if (!text) return;
    if (state.metadata) state.metadata.push(text);
    else if (state.destination === 'body') {
      const previous = runs.at(-1);
      if (previous?.style === state.style) previous.text += text;
      else runs.push({ text, style: state.style });
    }
  };

  const getDecoder = () => {
    const font = state.font ?? defaultFont;
    const codepage = (font === undefined ? undefined : fonts.get(font)) ?? state.codepage;
    let decoder = decoders.get(codepage);
    if (!decoder) {
      try {
        decoder = new TextDecoder(CODEPAGE_LABELS.get(codepage) ?? `windows-${codepage}`, {
          ignoreBOM: true,
        });
      } catch {
        decoder = new TextDecoder('windows-1252');
      }
      decoders.set(codepage, decoder);
    }
    return decoder;
  };

  const flushBytes = (stream = false) => {
    if (!pendingLength && !activeDecoder) return;
    const decoder = activeDecoder ?? getDecoder();
    append(decoder.decode(pending.subarray(0, pendingLength), { stream }));
    pendingLength = 0;
    activeDecoder = stream ? decoder : undefined;
  };

  const pushByte = (byte: number) => {
    if (fallback > 0) fallback--;
    else if (state.destination === 'body' || state.metadata) {
      pending[pendingLength++] = byte;
      if (pendingLength === pending.length) flushBytes(true);
    }
  };

  const pushCharacter = (text: string) => {
    if (fallback > 0) fallback--;
    else append(text);
  };

  for (let pos = 0; pos < bytes.length;) {
    if (pos >= nextProgress) {
      ctx.onProgress?.({ stage: 'parsing', percent: Math.round((pos / bytes.length) * 95) });
      nextProgress = pos + 65536;
    }
    const byte = bytes[pos++]!;
    if (byte === 123) {
      flushBytes();
      fallback = 0;
      if (stack.length >= DEPTH_LIMIT) throw new Error('RTF group nesting limit exceeded');
      const alternate = state.alternateGroups;
      if (alternate) state.alternateGroups = alternate - 1;
      stack.push(state);
      state = { ...state, ignorable: false, alternateGroups: undefined };
      if (alternate === 2) {
        state.destination = 'ignore';
        state.metadata = undefined;
      }
      continue;
    }
    if (byte === 125) {
      flushBytes();
      fallback = 0;
      const parent = stack.pop();
      if (!parent) throw new Error('Invalid RTF group ending');
      if (
        state.destination === 'styles' &&
        state.styleDefinition !== parent.styleDefinition &&
        state.styleDefinition !== undefined
      ) {
        styles.set(state.styleDefinition, { heading: state.heading, flags: state.style });
      }
      if (state.metadata && state.metadata !== parent.metadata) {
        const value = state.metadata.join('').trim();
        if (value && state.destination === 'title') details.title = value;
        if (value && state.destination === 'author') details.authors = [value];
      }
      const image =
        state.picture && state.picture !== parent.picture
          ? finishPicture(state.picture)
          : undefined;
      if (image) {
        if (runs.length) yield { kind: 'paragraph', runs, heading: state.heading };
        runs = [];
        yield image;
        imageInParagraph = true;
      }
      state = parent;
      if (!stack.length) break;
      continue;
    }
    if (byte === 10 || byte === 13) continue;
    if (byte !== 92) {
      if (state.destination === 'picture' && state.picture?.type) {
        if (byte === 32 || byte === 9) continue;
        const digit = hexDigit(byte);
        if (digit < 0) state.picture.invalid = true;
        else if (state.picture.halfByte === undefined) state.picture.halfByte = digit;
        else {
          pushPictureByte(state.picture, state.picture.halfByte * 16 + digit);
          state.picture.halfByte = undefined;
        }
      } else pushByte(byte);
      continue;
    }

    const control = bytes[pos++]!;
    if (control === 39) {
      const high = hexDigit(bytes[pos++]!);
      const low = hexDigit(bytes[pos++]!);
      if (high >= 0 && low >= 0) pushByte(high * 16 + low);
      continue;
    }
    if (control === 92 || control === 123 || control === 125) {
      pushByte(control);
      continue;
    }
    flushBytes();
    if (control === 42) {
      state.ignorable = true;
      continue;
    }
    if (!isLetter(control)) {
      if (control === 126) pushCharacter('\u00a0');
      else if (control === 45) pushCharacter('\u00ad');
      else if (control === 95) pushCharacter('\u2011');
      else if ((control === 10 || control === 13) && state.destination === 'body') {
        if (control === 13 && bytes[pos] === 10) pos++;
        if (fallback > 0) fallback--;
        else {
          yield { kind: 'paragraph', runs, heading: state.heading };
          runs = [];
          imageInParagraph = false;
        }
      }
      continue;
    }

    const wordStart = pos - 1;
    while (isLetter(bytes[pos]!)) pos++;
    let word = '';
    if (pos - wordStart <= 32) {
      for (let index = wordStart; index < pos; index++) word += String.fromCharCode(bytes[index]!);
    }
    const negative = bytes[pos] === 45 && isDigit(bytes[pos + 1]!);
    if (negative) pos++;
    let parameter: number | undefined;
    if (isDigit(bytes[pos]!)) {
      parameter = 0;
      while (isDigit(bytes[pos]!))
        parameter = Math.min(0x7fffffff, parameter * 10 + bytes[pos++]! - 48);
      if (negative) parameter = -parameter;
    }
    if (bytes[pos] === 32) pos++;

    if (word === 'bin') {
      if (parameter === undefined || parameter < 0 || pos + parameter > bytes.length)
        throw new Error('Invalid RTF binary data');
      if (fallback > 0) fallback--;
      else if (state.destination === 'picture' && state.picture?.type && !state.picture.invalid) {
        const end = pos + parameter;
        for (let index = pos; index < end && !state.picture.invalid; index++)
          pushPictureByte(state.picture, bytes[index]!);
      }
      pos += parameter;
      continue;
    }
    if (fallback > 0) {
      fallback--;
      continue;
    }
    if (state.destination === 'ignore') continue;
    if (state.ignorable) {
      state.ignorable = false;
      if (word !== 'shppict' && word !== 'ud') {
        state.destination = 'ignore';
        state.metadata = undefined;
        continue;
      }
    }
    if (IGNORED.has(word)) {
      state.destination = 'ignore';
      state.metadata = undefined;
      continue;
    }
    if (word === 'u' && parameter !== undefined) {
      append(String.fromCharCode(parameter));
      fallback = state.unicodeSkip;
      continue;
    }
    if (word === 'uc' && parameter !== undefined) {
      state.unicodeSkip = Math.max(0, parameter);
      continue;
    }
    if (word === 'upr') state.alternateGroups = 2;
    if (word === 'f' && parameter !== undefined) state.font = parameter;
    if (word === 'fonttbl') state.destination = 'font';
    if (word === 'stylesheet') state.destination = 'styles';
    if (word === 'info') state.destination = 'info';

    if (state.destination === 'info' && (word === 'title' || word === 'author')) {
      state.destination = word;
      state.metadata = [];
      continue;
    }
    const escaped = ESCAPED.get(word);
    if (escaped) {
      append(escaped);
      continue;
    }
    if (state.destination === 'font' && state.font !== undefined && parameter !== undefined) {
      const codepage =
        word === 'cpg'
          ? parameter
          : word === 'fcharset'
            ? CHARSET_CODEPAGE.get(parameter)
            : undefined;
      if (codepage) fonts.set(state.font, codepage);
    }
    if (state.destination === 'body' || state.destination === 'styles') {
      if (word === 's' && parameter !== undefined) {
        if (state.destination === 'styles') state.styleDefinition = parameter;
        else {
          state.heading = styles.get(parameter)?.heading;
          state.style = styles.get(parameter)?.flags ?? 0;
        }
      }
      if (word === 'outlinelevel' && parameter !== undefined) {
        state.heading = parameter >= 0 && parameter < 9 ? parameter + 1 : undefined;
      }
      if (word === 'pard') state.heading = undefined;
      if (word === 'plain') {
        state.style = 0;
        state.font = defaultFont;
      }
      if (word === 'ulnone') state.style &= ~WordStyle.Underline;
      const flag = STYLE_FLAGS.get(word);
      if (flag) state.style = parameter === 0 ? state.style & ~flag : state.style | flag;
    }
    if (state.destination === 'body') {
      if (word === 'pict') {
        state.destination = 'picture';
        state.picture = { offset: wordStart, parts: [], bytes: [], length: 0 };
      } else if (word === 'ansicpg' && parameter !== undefined) state.codepage = parameter;
      else if (word === 'deff' && parameter !== undefined) defaultFont = parameter;
      else if (word === 'mac') state.codepage = 10000;
      else if (word === 'pc') state.codepage = 437;
      else if (word === 'pca') state.codepage = 850;
      else if (word === 'line') append('\n');
      else if (word === 'par' || word === 'page' || word === 'sect' || word === 'cell') {
        if (runs.length || (!imageInParagraph && word === 'par'))
          yield { kind: 'paragraph', runs, heading: state.heading };
        runs = [];
        imageInParagraph = false;
      }
    } else if (state.destination === 'picture' && state.picture) {
      if (word === 'pngblip') state.picture.type = 'image/png';
      if (word === 'jpegblip') state.picture.type = 'image/jpeg';
    }
  }
  if (stack.length) throw new Error('Unclosed RTF group');
  flushBytes();
  if (runs.length) yield { kind: 'paragraph', runs };
}

export class RtfParser implements BookFormatParser {
  readonly format = 'rtf' as const;
  readonly extensions = ['.rtf'] as const;

  canParse(fileName: string): boolean {
    return fileName.toLowerCase().endsWith('.rtf');
  }

  async ingest(ctx: ParseContext): Promise<BookMetadata> {
    const bytes = new Uint8Array(await ctx.blob.arrayBuffer());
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
    return saveWordBook(ctx, this.format, rtfBlocks(bytes.subarray(start), details, ctx), details);
  }
}
